/**
 * Deterministic gate between the model's output and the API response.
 *
 * It guarantees that every item cites at least one real, pre-cutoff source, that source text
 * is verbatim input, and that every open structured event is cited somewhere. It does NOT
 * judge whether an item's wording, priority or state agrees with the sources it cites.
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
  "Auto-surfaced by grounding verifier: omitted from model synthesis";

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
