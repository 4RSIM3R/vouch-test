/**
 * Deterministic gate between the model's output and the API response.
 *
 * It guarantees that every item cites at least one real, pre-cutoff source, that source text
 * is verbatim input, that every model-assigned state agrees with the temporal buckets and
 * resolution evidence of its cited sources, that every HH:MM time and currency amount in an item
 * appears in that item's own sources, and that every open structured event is cited somewhere.
 * It does NOT judge whether the rest of an item's wording, or its priority, matches its sources.
 */

import type {
  HandoverItem,
  HandoverPriority,
  HandoverResponse,
  HandoverSource,
  HandoverState,
  Hotel,
} from "../types";
import { GroundingVerificationError } from "./errors";
import { toHotelClockTime } from "./time-window";

export interface AllowedSourceEntry {
  id: string;
  source: HandoverSource;
  status?: string | null;
  bucket: "tonight" | "prior" | "undated";
}

export interface RawSynthesizedItem {
  text: string;
  priority: HandoverPriority;
  state: HandoverState;
  refs: string[];
  room?: string | null;
  category?: string | null;
  flags?: string[];
}

export interface RawSynthesizedHandover {
  items: RawSynthesizedItem[];
  warnings: string[];
}

export interface GroundingAudit {
  droppedRefs: Array<{
    itemText: string;
    refId: string;
    reason: "unknown_or_future_ref";
  }>;
  droppedUngroundedItems: Array<{ text: string; originalRefs: string[] }>;
  autoSurfacedOpenEventIds: string[];
  duplicateRefsRemoved: number;
  /** Open structured events existed, but no verified model item cited any of them. */
  suspectedSuppression: boolean;
}

export interface VerifiedHandoverResult {
  response: HandoverResponse;
  audit: GroundingAudit;
}

export interface VerifyHandoverParams {
  hotel: Hotel;
  morningDate: string;
  raw: RawSynthesizedHandover;
  /** Sources at or before the cutoff, keyed by ref ID. Anything absent cannot be cited. */
  allowedSources: Map<string, AllowedSourceEntry>;
  meta: {
    eventCount: number;
    excludedFutureEvents: number;
    proseChunks: number;
    generatedAt?: string;
    mode?: "live" | "preview";
  };
}

const PRIORITY_ORDER: Record<HandoverPriority, number> = {
  act: 0,
  pending: 1,
  fyi: 2,
};

const STATE_ORDER: Record<HandoverState, number> = {
  still_open: 0,
  new_tonight: 1,
  newly_resolved: 2,
  resolved_earlier: 3,
};

const FALLBACK_TEXT_LIMIT = 280;
const FALLBACK_FLAG =
  "Auto-surfaced by grounding verifier: omitted from model synthesis (thread state unverified)";

export function verifyAndAssembleHandover(
  params: VerifyHandoverParams
): VerifiedHandoverResult {
  const { hotel, morningDate, raw, allowedSources, meta } = params;

  const audit: GroundingAudit = {
    droppedRefs: [],
    droppedUngroundedItems: [],
    autoSurfacedOpenEventIds: [],
    duplicateRefsRemoved: 0,
    suspectedSuppression: false,
  };

  const verified = verifyItems(raw.items, allowedSources, audit);
  assertNotSuppressed(raw, verified, allowedSources, audit);
  assertStatesMatchSources(verified, allowedSources);
  assertFactsMatchSources(verified, allowedSources, hotel.timezone);

  const referencedIds = new Set(verified.flatMap((item) => item.refs));
  const openEvents = [...allowedSources].filter(([, entry]) =>
    isOpenEvent(entry)
  );
  const missedEvents = openEvents.filter(([id]) => !referencedIds.has(id));
  audit.autoSurfacedOpenEventIds = missedEvents.map(([id]) => id);
  audit.suspectedSuppression =
    openEvents.length > 0 && missedEvents.length === openEvents.length;

  const items = [
    ...verified,
    ...missedEvents.map(([id, entry]) => fallbackItem(id, entry)),
  ]
    // Array.prototype.sort is stable, so ties keep the model's order.
    .sort(
      (a, b) =>
        PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
        STATE_ORDER[a.state] - STATE_ORDER[b.state]
    )
    .map((item, index) => ({ id: `item_${index + 1}`, ...item }));

  return {
    response: {
      morningDate,
      hotel,
      items,
      sources: collectSources(items, allowedSources),
      warnings: buildWarnings(raw.warnings, audit, allowedSources.size, meta),
      meta: {
        eventCount: meta.eventCount,
        excludedFutureEvents: meta.excludedFutureEvents,
        proseChunks: meta.proseChunks,
        generatedAt: meta.generatedAt ?? new Date().toISOString(),
        ...(meta.mode ? { mode: meta.mode } : {}),
      },
    },
    audit,
  };
}

/** Strips unknown refs, then drops items left with no text or no evidence. */
function verifyItems(
  rawItems: RawSynthesizedItem[],
  allowedSources: Map<string, AllowedSourceEntry>,
  audit: GroundingAudit
): HandoverItem[] {
  const verified: HandoverItem[] = [];

  for (const item of rawItems) {
    const text = item.text.trim();
    const uniqueRefs = [...new Set(item.refs)];
    audit.duplicateRefsRemoved += item.refs.length - uniqueRefs.length;

    const refs = uniqueRefs.filter((refId) => {
      if (allowedSources.has(refId)) return true;
      audit.droppedRefs.push({
        itemText: text,
        refId,
        reason: "unknown_or_future_ref",
      });
      return false;
    });

    if (!text || refs.length === 0) {
      audit.droppedUngroundedItems.push({
        text,
        originalRefs: [...item.refs],
      });
      continue;
    }

    const category = item.category?.trim();
    const flags = cleanStrings(item.flags ?? []);
    verified.push({
      text,
      priority: item.priority,
      state: item.state,
      refs,
      room: item.room?.trim() || null,
      ...(category ? { category } : {}),
      ...(flags.length ? { flags } : {}),
    });
  }

  return verified;
}

/** Input existed but nothing usable came back: fail loudly rather than report "all clear". */
function assertNotSuppressed(
  raw: RawSynthesizedHandover,
  verified: HandoverItem[],
  allowedSources: Map<string, AllowedSourceEntry>,
  audit: GroundingAudit
): void {
  if (allowedSources.size === 0 || verified.length > 0) return;

  // Prose has no status, so any prose chunk may describe something still open.
  const potentiallyOpen = [...allowedSources.values()].filter(
    (entry) => isOpenEvent(entry) || entry.source.kind === "prose"
  ).length;

  const details = [
    `Sources supplied: ${allowedSources.size}`,
    `Open events or prose excerpts: ${potentiallyOpen}`,
    `Items returned by the model: ${raw.items.length}`,
  ];

  if (raw.items.length === 0) {
    throw new GroundingVerificationError(
      "The model returned an empty handover although input was supplied.",
      {
        code:
          potentiallyOpen > 0
            ? "SUSPECTED_PROMPT_INJECTION_SUPPRESSION"
            : "GROUNDING_VERIFICATION_FAILED",
        details,
      }
    );
  }

  const unknownRefs = [...new Set(audit.droppedRefs.map((ref) => ref.refId))];
  if (unknownRefs.length > 0) {
    details.push(`Unknown or post-cutoff refs: ${unknownRefs.join(", ")}`);
  }
  throw new GroundingVerificationError(
    "None of the generated handover items could be traced to the supplied input.",
    { code: "GROUNDING_VERIFICATION_FAILED", details }
  );
}

function normalizedStatus(entry: AllowedSourceEntry): string {
  return (entry.status ?? entry.source.status ?? "").trim().toLowerCase();
}

/**
 * Rejects model-assigned states that contradict the temporal buckets or resolution statuses
 * of their cited sources (caught via TLA-ts formal verification of state transitions).
 */
export function findStateTransitionViolation(
  state: HandoverState,
  refs: string[],
  allowedSources: Map<string, AllowedSourceEntry>
): string | null {
  const entries = refs
    .map((id) => allowedSources.get(id))
    .filter((entry): entry is AllowedSourceEntry => entry !== undefined);
  if (entries.length === 0) return null;

  const hasTonight = entries.some((entry) => entry.bucket === "tonight");
  const hasPrior = entries.some((entry) => entry.bucket === "prior");
  const hasUndated = entries.some((entry) => entry.bucket === "undated");
  // A resolved prior structured event (e.g. a normal check-in) can be cited as baseline context
  // for a discrepancy first discovered tonight without turning a `new_tonight` issue into carry-over.
  const hasPriorIssue = entries.some(
    (entry) =>
      entry.bucket === "prior" &&
      !(entry.source.kind === "event" && normalizedStatus(entry) === "resolved")
  );

  if (!hasUndated) {
    if (state === "new_tonight" && (!hasTonight || hasPriorIssue)) {
      return `state "new_tonight" requires tonight evidence and cannot carry over a prior issue, but refs [${refs.join(", ")}] violate this`;
    }
    if (state === "still_open" && !hasPrior) {
      return `state "still_open" requires prior-shift evidence, but refs [${refs.join(", ")}] contain only tonight records`;
    }
    if (state === "newly_resolved" && (!hasPrior || !hasTonight)) {
      return `state "newly_resolved" requires both prior and tonight sources, but refs [${refs.join(", ")}] do not span both`;
    }
    if (state === "resolved_earlier" && (!hasPrior || hasTonight)) {
      return `state "resolved_earlier" requires only prior sources, but refs [${refs.join(", ")}] include tonight records or lack prior history`;
    }
  }

  const allStructuredEvents = entries.every(
    (entry) => entry.source.kind === "event"
  );
  if (allStructuredEvents) {
    if (
      state === "newly_resolved" &&
      !entries.some(
        (entry) =>
          entry.bucket === "tonight" && normalizedStatus(entry) === "resolved"
      )
    ) {
      return `state "newly_resolved" has no resolved tonight structured event among refs [${refs.join(", ")}]`;
    }
    if (
      state === "resolved_earlier" &&
      !entries.some(
        (entry) =>
          entry.bucket === "prior" && normalizedStatus(entry) === "resolved"
      )
    ) {
      return `state "resolved_earlier" has no resolved prior structured event among refs [${refs.join(", ")}]`;
    }
  }

  return null;
}

function assertStatesMatchSources(
  verified: HandoverItem[],
  allowedSources: Map<string, AllowedSourceEntry>
): void {
  const violations: string[] = [];
  for (const item of verified) {
    const violation = findStateTransitionViolation(
      item.state,
      item.refs,
      allowedSources
    );
    if (violation) {
      violations.push(`"${truncate(item.text)}": ${violation}`);
    }
  }
  if (violations.length > 0) {
    throw new GroundingVerificationError(
      "Generated handover contains item state(s) that contradict their cited source timestamps or statuses.",
      {
        code: "INVALID_STATE_TRANSITION",
        details: violations,
      }
    );
  }
}

// ---------------------------------------------------------------------------
// Facts: clock times and currency amounts
// ---------------------------------------------------------------------------

/** An ISO date-time up to its seconds; the UTC offset after it is dropped, not read as a time. */
const ISO_DATE_TIME =
  /(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?|\s\d{2}:\d{2}:\d{2}(?:\.\d+)?))(?:Z|[+-]\d{2}:?\d{2})?/gi;
/** "03:05", "3:05", "3:05 pm". The lookbehinds skip seconds ("03:05:00") and "UTC+08:00". */
const CLOCK_TIME =
  /(?<!\d)(?<!\d:)(?<!(?:UTC|GMT)\s?[+-])([01]?\d|2[0-3]):([0-5]\d)(?!\d)(?:\s*([ap])\.?\s?m\b)?/gi;
/** "6am", "3 a.m.", "6.30pm" */
const MERIDIEM_TIME = /(?<![\d:.])(\d{1,2})(?:\.([0-5]\d))?\s*([ap])\.?\s?m\b/gi;
/** "2330hrs", "0305h" */
const MILITARY_TIME = /(?<!\d)([01]\d|2[0-3])([0-5]\d)\s?h(?:rs?|ours?)?\b/gi;
/** Indonesian and Malay: "jam 3 pagi", "pukul 20.30" */
const JAM_TIME =
  /\b(?:jam|pukul)\s*(\d{1,2})(?:[.:]([0-5]\d))?(?!\d)(?:\s*(pagi|siang|sore|malam)\b)?/gi;
/** "3点", "凌晨3点", "晚上十一点半", "3点05分" */
const CJK_TIME =
  /(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2}|十[一二]?|[一二两兩三四五六七八九])\s*[点點时時](?:\s*(半)|\s*([0-5]?\d)(?!\d))?/g;
const CJK_DIGITS = "零一二三四五六七八九十";

function toClock(hour: number, minute: number): string | null {
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function applyMeridiem(hour: number, meridiem: string | undefined): number {
  if (!meridiem || hour > 12) return hour;
  return (hour % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
}

function applyJamPeriod(hour: number, period: string | undefined): number {
  if (!period || hour > 12) return hour;
  if (period === "pagi") return hour % 12;
  // "jam 1 malam" is after midnight, "jam 8 malam" is the evening, "jam 11 siang" is before noon.
  if (period === "malam") return hour === 12 ? 0 : hour >= 6 ? hour + 12 : hour;
  if (period === "siang" && hour >= 10) return hour;
  return (hour % 12) + 12;
}

function applyCjkPeriod(hour: number, period: string | undefined): number {
  if (!period || hour > 12) return hour;
  if (period === "中午") return hour >= 10 ? hour : hour + 12;
  if (period === "下午" || period === "傍晚") return (hour % 12) + 12;
  if (period === "晚上") return hour === 12 ? 0 : hour >= 5 ? hour + 12 : hour;
  return period === "上午" ? hour : hour % 12;
}

function readCjkHour(value: string): number {
  if (/^\d/.test(value)) return Number(value);
  if (value === "两" || value === "兩") return 2;
  if (value.length === 2) return 10 + CJK_DIGITS.indexOf(value[1]);
  return CJK_DIGITS.indexOf(value);
}

interface ClockMention {
  written: string;
  clock: string;
}

/** Explicit HH:MM times. Bare hours such as "around 2am" are too approximate to reject on. */
function findClockTimes(text: string): ClockMention[] {
  const plain = text.replaceAll("：", ":").replace(ISO_DATE_TIME, "$1 ");
  return [...plain.matchAll(CLOCK_TIME)].map((match) => ({
    written: match[0],
    clock: toClock(applyMeridiem(Number(match[1]), match[3]), Number(match[2]))!,
  }));
}

/** Every time a source states, in any notation that an item could fairly rewrite as HH:MM. */
function collectSourceClockTimes(corpus: string): Set<string> {
  const times = new Set(findClockTimes(corpus).map(({ clock }) => clock));
  const add = (hour: number, minute: string | undefined) => {
    const clock = toClock(hour, Number(minute ?? 0));
    if (clock) times.add(clock);
  };

  for (const match of corpus.matchAll(MERIDIEM_TIME)) {
    if (Number(match[1]) <= 12) add(applyMeridiem(Number(match[1]), match[3]), match[2]);
  }
  for (const match of corpus.matchAll(MILITARY_TIME)) add(Number(match[1]), match[2]);
  for (const match of corpus.matchAll(JAM_TIME)) {
    add(applyJamPeriod(Number(match[1]), match[3]?.toLowerCase()), match[2]);
  }
  for (const match of corpus.matchAll(CJK_TIME)) {
    add(applyCjkPeriod(readCjkHour(match[2]), match[1]), match[3] ? "30" : match[4]);
  }
  if (/\b(?:noon|midday)\b/i.test(corpus)) times.add("12:00");
  if (/\bmidnight\b/i.test(corpus)) times.add("00:00");
  return times;
}

const NUMBER = "(\\d[\\d.,]*\\d|\\d)";
const MULTIPLIER = "(?:\\s?(k|rb|ribu|jt|juta|mio|million|万|萬)(?![a-z]))?";
const CURRENCY_CODE = "SGD|USD|EUR|GBP|AUD|MYR|IDR|THB|JPY|CNY|RMB|HKD|PHP|VND|Rp";
const CURRENCY_BEFORE = new RegExp(
  `(?:(?<![a-z])(?:${CURRENCY_CODE}|US\\$|S\\$)|[$€£¥])\\s*${NUMBER}${MULTIPLIER}`,
  "gi",
);
/** In "room 214 SGD 100" the code belongs to the number after it, hence the last lookahead. */
const CURRENCY_AFTER = new RegExp(
  `(?<![\\d.,])${NUMBER}${MULTIPLIER}\\s*(?:(?:${CURRENCY_CODE})(?![a-z])|[$€£¥])(?!\\s*\\d)`,
  "gi",
);
/** Ringgit is matched in capitals only, because "Rm 204" is a room. */
const RINGGIT_BEFORE = new RegExp(`(?<![A-Za-z])RM\\s*${NUMBER}${MULTIPLIER}`, "g");
const RINGGIT_AFTER = new RegExp(
  `(?<![\\d.,])${NUMBER}${MULTIPLIER}\\s*RM(?![A-Za-z])(?!\\s*\\d)`,
  "g",
);
const ANY_NUMBER = new RegExp(`${NUMBER}${MULTIPLIER}`, "gi");

/** "500,000", "500.000" and "500000" -> 500000; "100.00" -> 100; "1.234,50" -> 1234.5 */
function parseAmount(written: string): number {
  const lastSeparator = Math.max(written.lastIndexOf(","), written.lastIndexOf("."));
  if (lastSeparator < 0) return Number(written);
  const digitsOnly = written.replace(/[.,]/g, "");
  const isMixed = written.includes(",") && written.includes(".");
  const separatorCount = written.length - digitsOnly.length;
  const isGrouped = /^[1-9]\d{0,2}(?:[.,]\d{3})+$/.test(written);
  if (!isMixed && (isGrouped || separatorCount > 1)) return Number(digitsOnly);
  const whole = written.slice(0, lastSeparator).replace(/[.,]/g, "");
  return Number(`${whole}.${written.slice(lastSeparator + 1)}`);
}

function multiplierOf(suffix: string | undefined): number {
  if (!suffix) return 1;
  if (/^(?:k|rb|ribu)$/i.test(suffix)) return 1_000;
  return /^[万萬]$/.test(suffix) ? 10_000 : 1_000_000;
}

function canonicalAmount(written: string, suffix: string | undefined): string {
  return String(parseAmount(written) * multiplierOf(suffix));
}

function findCurrencyAmounts(text: string): { written: string; amount: string }[] {
  return [CURRENCY_BEFORE, CURRENCY_AFTER, RINGGIT_BEFORE, RINGGIT_AFTER].flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => ({
      written: match[0],
      amount: canonicalAmount(match[1], match[2]),
    }))
  );
}

/** The manager's own 07:00 cutoff is context every item may mention without a source. */
function isShiftCutoffMention(clock: string, sentence: string): boolean {
  return clock === "07:00" && /cut-?off|shift/i.test(sentence);
}

/**
 * Names every HH:MM time and currency amount in an item that none of its own cited sources
 * state, or returns null. Pass the hotel's `timezone` so that a timestamp logged in another
 * offset also supports its local time.
 */
export function findUnsupportedFactViolation(
  text: string,
  flags: string[] | undefined,
  refs: string[],
  allowedSources: Map<string, AllowedSourceEntry>,
  timezone?: string
): string | null {
  const parts = [text, ...(flags ?? [])];
  const times = parts
    .flatMap((part) => part.split(/[.!?](?=\s|$)|[。！？\n]/))
    .flatMap((sentence) =>
      findClockTimes(sentence).filter(
        ({ clock }) => !isShiftCutoffMention(clock, sentence)
      )
    );
  const amounts = parts.flatMap(findCurrencyAmounts);
  if (times.length === 0 && amounts.length === 0) return null;

  const sources = refs
    .map((id) => allowedSources.get(id)?.source)
    .filter((source): source is HandoverSource => source !== undefined);
  // Joined by line so that values from different fields never run together.
  const citedCorpus = sources
    .flatMap((source) => [
      source.timestamp,
      source.room,
      source.guest,
      source.shiftLabel,
      source.text,
    ])
    .filter(Boolean)
    .join("\n");

  const supportedTimes = collectSourceClockTimes(citedCorpus);
  if (timezone) {
    for (const { timestamp } of sources) {
      const local = timestamp ? toHotelClockTime(timestamp, timezone) : null;
      if (local) supportedTimes.add(local);
    }
  }
  const supportedAmounts = new Set(
    [...citedCorpus.matchAll(ANY_NUMBER)].map((match) =>
      canonicalAmount(match[1], match[2])
    )
  );

  const unsupported = new Set([
    ...times
      .filter(({ clock }) => !supportedTimes.has(clock))
      .map(({ written }) => `clock time "${written}"`),
    ...amounts
      .filter(({ amount }) => !supportedAmounts.has(amount))
      .map(({ written }) => `currency amount "${written}"`),
  ]);
  if (unsupported.size === 0) return null;
  return `${[...unsupported].join(", ")} not found in the item's own cited refs [${refs.join(", ")}]`;
}

function assertFactsMatchSources(
  verified: HandoverItem[],
  allowedSources: Map<string, AllowedSourceEntry>,
  timezone: string
): void {
  const violations: string[] = [];
  for (const item of verified) {
    const violation = findUnsupportedFactViolation(
      item.text,
      item.flags,
      item.refs,
      allowedSources,
      timezone
    );
    if (violation) {
      violations.push(`"${truncate(item.text)}": ${violation}`);
    }
  }
  if (violations.length > 0) {
    throw new GroundingVerificationError(
      "Generated handover contains clock time(s) or currency amount(s) that the item's own cited sources do not state.",
      {
        code: "UNSUPPORTED_FACT_IN_ITEM",
        details: violations,
      }
    );
  }
}

function isOpenEvent(entry: AllowedSourceEntry): boolean {
  if (entry.source.kind !== "event") return false;
  const status = normalizedStatus(entry);
  return status === "unresolved" || status === "pending";
}

function fallbackItem(id: string, entry: AllowedSourceEntry): HandoverItem {
  const { source } = entry;
  const label = source.room ? `Room ${source.room}` : source.type;
  const description =
    source.text.replace(/\s+/g, " ").trim() ||
    `Event ${id} was logged without a description`;

  return {
    text: truncate(label ? `${label}: ${description}` : description),
    priority: normalizedStatus(entry) === "unresolved" ? "act" : "pending",
    state: entry.bucket === "tonight" ? "new_tonight" : "still_open",
    refs: [id],
    room: source.room ?? null,
    category: source.type ?? undefined,
    flags: [FALLBACK_FLAG],
  };
}

function truncate(text: string): string {
  // Split by code point so a surrogate pair is never cut in half.
  const characters = [...text];
  if (characters.length <= FALLBACK_TEXT_LIMIT) return text;
  return `${characters
    .slice(0, FALLBACK_TEXT_LIMIT - 1)
    .join("")
    .trimEnd()}…`;
}

/** Source text comes only from the request input; the model never supplies it. */
function collectSources(
  items: HandoverItem[],
  allowedSources: Map<string, AllowedSourceEntry>
): Record<string, HandoverSource> {
  const ids = new Set(items.flatMap((item) => item.refs));
  // fromEntries defines own properties, so an event ID such as "__proto__" stays plain data.
  return Object.fromEntries(
    [...ids].map((id) => [id, allowedSources.get(id)!.source])
  );
}

function buildWarnings(
  rawWarnings: string[],
  audit: GroundingAudit,
  sourceCount: number,
  meta: VerifyHandoverParams["meta"]
): string[] {
  const warnings = [...rawWarnings];

  if (sourceCount === 0) {
    warnings.push(
      meta.excludedFutureEvents > 0
        ? "No input at or before the shift cutoff; verify the feed and the selected morning."
        : "No input received; verify the feed."
    );
  }

  const surfaced = audit.autoSurfacedOpenEventIds;
  if (surfaced.length > 0) {
    warnings.push(
      `Grounding verifier added ${surfaced.length} open event(s) that the generated handover did not cite: ${surfaced.join(", ")}. Check whether they are still open.`
    );
  }

  const refCount = audit.droppedRefs.length;
  const itemCount = audit.droppedUngroundedItems.length;
  if (refCount > 0 || itemCount > 0) {
    warnings.push(
      `Grounding verifier removed ${refCount} unverified reference(s) and ${itemCount} unsupported statement(s) from the generated handover.`
    );
  }

  return cleanStrings(warnings);
}

/** Trims, drops blanks and removes duplicates, keeping first-seen order. */
function cleanStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
