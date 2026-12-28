/**
 * TEMPORARY preview builder for UI development. Not the reconciliation backend.
 *
 * - The 29 and 30 May 2026 handovers for the supplied sample are hand-written. They are used only
 *   when the input fingerprint matches that sample exactly, so they can never describe other data.
 * - Everything else gets an unreconciled listing of the input, and says so in `warnings`.
 * - Source text is always sliced from the request, never stored here.
 */
import type {
  FrontDeskEvent,
  HandoverItem,
  HandoverRequest,
  HandoverResponse,
  HandoverSource,
} from "./types";

const DAY_MS = 86_400_000;
const SAMPLE_FINGERPRINT = "be80becc";

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

function offsetMinutes(timezone: string, instant: number): number {
  if (/^(z|utc)$/i.test(timezone)) return 0;
  const fixed = /^([+-])(\d{2}):?(\d{2})$/.exec(timezone);
  if (fixed) {
    return (fixed[1] === "-" ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3]));
  }
  // IANA name: Intl throws RangeError when it is unknown.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const local = Date.UTC(
    get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"),
  );
  return Math.round((local - instant) / 60_000);
}

/** UTC midnight of a calendar date, used as a timezone-free day number. */
function parseDay(date: string): number {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== date) {
    throw new RangeError(`Invalid morningDate: ${date}`);
  }
  return day;
}

/** The instant of 07:00 hotel-local time on the given day. */
function shiftEnd(day: number, timezone: string): number {
  const local = day + 7 * 3_600_000;
  const guess = local - offsetMinutes(timezone, local) * 60_000;
  return local - offsetMinutes(timezone, guess) * 60_000;
}

function parseTimestamp(event: FrontDeskEvent): number {
  const instant = Date.parse(event.timestamp);
  if (Number.isNaN(instant)) throw new RangeError(`Invalid timestamp on event ${event.id}`);
  return instant;
}

function formatDay(day: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric",
  }).format(day);
}

function eventShiftLabel(instant: number, timezone: string): string {
  const local = instant + offsetMinutes(timezone, instant) * 60_000;
  let day = Math.floor(local / DAY_MS) * DAY_MS;
  if (instant > shiftEnd(day, timezone)) day += DAY_MS;
  return `Shift ending ${formatDay(day)}, 07:00`;
}

// ---------------------------------------------------------------------------
// Prose
// ---------------------------------------------------------------------------

interface ProseChunk {
  id: string;
  /** Exact substring of `proseText`. */
  text: string;
  heading: string | null;
  /** Morning the entry was handed over, or null when the log gives no usable date. */
  morning: number | null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Reads e.g. "Night of Wed 27 May → morning Thu 28 May". A missing year is the one nearest `near`. */
function headingMorning(heading: string, near: number): number | null {
  const find = (label: string): number | null => {
    const iso = new RegExp(`${label}\\D{0,12}(\\d{4}-\\d{2}-\\d{2})`, "i").exec(heading);
    if (iso) {
      const day = Date.parse(`${iso[1]}T00:00:00Z`);
      return Number.isNaN(day) ? null : day;
    }
    const match = new RegExp(
      `${label}\\s+(?:of\\s+)?(?:[a-z]+,?\\s+)?(\\d{1,2})\\s+([a-z]{3})[a-z]*(?:\\s+(\\d{4}))?`, "i",
    ).exec(heading);
    const month = match ? MONTHS.indexOf(match[2].toLowerCase()) : -1;
    if (!match || month < 0) return null;
    if (match[3]) return Date.UTC(Number(match[3]), month, Number(match[1]));
    const year = new Date(near).getUTCFullYear();
    return [year - 1, year, year + 1]
      .map((y) => Date.UTC(y, month, Number(match[1])))
      .reduce((best, d) => (Math.abs(d - near) < Math.abs(best - near) ? d : best));
  };
  const night = find("night");
  return find("morning") ?? (night === null ? null : night + DAY_MS);
}

/** Splits on headings, blank lines and list markers, keeping exact offsets into the input. */
function parseProse(prose: string, near: number): ProseChunk[] {
  const chunks: ProseChunk[] = [];
  const hasSections = /^##\s/m.test(prose);
  let heading: string | null = null;
  let morning: number | null = null;
  let start = -1;
  let end = -1;

  const flush = () => {
    const text = start < 0 ? "" : prose.slice(start, end).trim();
    if (text) {
      chunks.push({
        id: `prose_${String(chunks.length + 1).padStart(3, "0")}`, text, heading, morning,
      });
    }
    start = -1;
  };

  let offset = 0;
  for (const line of prose.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    const title = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    // A blockquote ahead of the first dated section describes the file, not the night.
    const preamble = hasSections && heading === null && /^>\s/.test(line);

    if (title) {
      flush();
      if (/^##\s/.test(line) || !hasSections) {
        heading = title[1];
        morning = headingMorning(heading, near);
      }
    } else if (!line.trim() || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) || preamble) {
      flush();
    } else {
      const bullet = /^\s*[-*•]\s+/.exec(line);
      if (bullet) flush();
      if (start < 0) start = lineStart + (bullet?.[0].length ?? 0);
      end = lineStart + line.length;
    }
  }
  flush();

  // Nothing but headings: keep the text rather than dropping it.
  if (chunks.length === 0 && prose.trim()) {
    chunks.push({ id: "prose_001", text: prose.trim(), heading, morning });
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Shared context
// ---------------------------------------------------------------------------

interface DatedEvent {
  /** Source ID. Equals `event.id` unless the feed repeats an ID. */
  ref: string;
  event: FrontDeskEvent;
  instant: number;
}

interface Context {
  events: DatedEvent[];
  excluded: DatedEvent[];
  prose: ProseChunk[];
  excludedProse: ProseChunk[];
  /** End of the previous shift: anything after it is new tonight. */
  previousEnd: number;
  day: number;
}

function buildContext(req: HandoverRequest): Context {
  const day = parseDay(req.morningDate);
  const cutoff = shiftEnd(day, req.hotel.timezone);
  const used = new Set<string>();
  const unique = (id: string) => {
    let ref = id;
    for (let n = 2; used.has(ref); n++) ref = `${id}#${n}`;
    used.add(ref);
    return ref;
  };
  const dated = req.events
    .map((event) => ({ ref: unique(event.id), event, instant: parseTimestamp(event) }))
    .sort((a, b) => a.instant - b.instant);
  const chunks = parseProse(req.proseText, day).map((c) => ({ ...c, id: unique(c.id) }));
  const inScope = (c: ProseChunk) => c.morning === null || c.morning <= day;
  return {
    events: dated.filter((e) => e.instant <= cutoff),
    excluded: dated.filter((e) => e.instant > cutoff),
    prose: chunks.filter(inScope),
    excludedProse: chunks.filter((c) => !inScope(c)),
    previousEnd: shiftEnd(day - DAY_MS, req.hotel.timezone),
    day,
  };
}

function buildSources(
  req: HandoverRequest, ctx: Context, items: HandoverItem[],
): Record<string, HandoverSource> {
  const available = new Map<string, HandoverSource>();
  for (const { ref, event, instant } of ctx.events) {
    available.set(ref, {
      text: event.description,
      kind: "event",
      timestamp: event.timestamp,
      room: event.room,
      guest: event.guest,
      type: event.type,
      status: event.status,
      shiftLabel: eventShiftLabel(instant, req.hotel.timezone),
    });
  }
  for (const chunk of ctx.prose) {
    available.set(chunk.id, {
      text: chunk.text,
      kind: "prose",
      timestamp: null,
      room: null,
      guest: null,
      type: null,
      status: null,
      shiftLabel: chunk.heading,
    });
  }
  const refs = [...new Set(items.flatMap((item) => item.refs))];
  // fromEntries defines own properties, so an ID such as "__proto__" is safe.
  return Object.fromEntries(
    refs.map((ref) => {
      const source = available.get(ref);
      if (!source) throw new Error(`Preview item cites unavailable source ${ref}`);
      return [ref, source];
    }),
  );
}

// ---------------------------------------------------------------------------
// Sample dataset: hand-written handovers
// ---------------------------------------------------------------------------

/** FNV-1a over every field the hand-written items rely on. Event order and CRLF do not matter. */
function fingerprint(req: HandoverRequest): string {
  const rows = req.events
    .map((e) =>
      JSON.stringify([e.id, e.timestamp, e.type, e.room, e.guest, e.description, e.status]),
    )
    .sort();
  const input = JSON.stringify([rows, req.proseText.replace(/\r\n/g, "\n").trim()]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

type ProseRef = (anchor: string) => string;

function sampleItems29(prose: ProseRef): HandoverItem[] {
  return [
    {
      id: "safe-208",
      text: "Room 208: the room safe would not open, with the guest's passport and some cash locked inside; resetting the code did not work. Confirm whether the safe was opened and the guest has left; if not, get maintenance or the safe company immediately.",
      priority: "act",
      state: "still_open",
      refs: [prose("208 房")],
      room: "208",
      category: "guest_urgent",
      flags: [
        "The early checkout and flight \"tomorrow\" (明天一早) belong to the Wed 27 → Thu 28 May log, not to this morning. No later entry confirms the outcome.",
      ],
    },
    {
      id: "early-checkout-220",
      text: "Room 220 (Daniel Foo): at 04:50 asked for a SGD 100 deposit refund and an invoice before leaving at 05:30. Check whether both were done, and complete them if not.",
      priority: "act",
      state: "new_tonight",
      refs: ["evt_0017"],
      room: "220",
      category: "checkout",
      flags: ["No entry confirms the departure, the refund or the invoice."],
    },
    {
      id: "passports",
      text: "Four passports are still recorded as not scanned or submitted to immigration: rooms 204, 207, 210 and 211. Check the scanner and submit them.",
      priority: "act",
      state: "still_open",
      refs: ["evt_0003", "evt_0009", prose("One late check-in around 1am")],
      category: "compliance",
      flags: [
        "Outstanding since the shifts ending 26 May (204) and 27 May (207, 210, 211). The log does not say whether the scanner is working again.",
        "Room 210 also had a late check-in around 1am on 28 May. Confirm which guest's passport is outstanding.",
      ],
    },
    {
      id: "no-show-312",
      text: "Room 312 (Lim Boon Heng): the one-night no-show charge is disputed. The guest says they phoned at 21:00 to cancel, within the window. Investigate before confirming or reversing the charge.",
      priority: "act",
      state: "still_open",
      refs: ["evt_0010", prose("312 那个 no-show"), "evt_0012"],
      room: "312",
      category: "billing",
      flags: [
        "Contradiction: the 27 May entry left the charge for the morning team to decide, the relief log says it was charged and settled, and the guest has since disputed it.",
        "The cancellation call could not be verified overnight.",
      ],
    },
    {
      id: "deposit-309",
      text: "Room 309 (Jaydeep Suthkumar): the SGD 100 deposit has not been collected; the card was declined on arrival. Settle it with the guest.",
      priority: "act",
      state: "still_open",
      refs: ["evt_0007", prose("309 — the guy"), "evt_0006"],
      room: "309",
      category: "billing",
      flags: ["A 4-night stay from 26 May points to checkout on Sat 30 May; no departure time is logged."],
    },
    {
      id: "occupancy-205",
      text: "Room 205 (Daniel Chen): the system shows the guest in-house until Sat 30 May, but relief staff found the door ajar, the bed not slept in and no luggage. Establish whether the guest left early before billing further nights.",
      priority: "act",
      state: "still_open",
      refs: ["evt_0024", prose("205 had the door ajar")],
      room: "205",
      category: "reconciliation",
      flags: ["Contradiction between the system record and the 27–28 May room check. An early checkout is suspected, not confirmed."],
    },
    {
      id: "ota-309",
      text: "Room 309: the booking name \"J. Suthar\" did not match the passport \"Jaydeep Suthkumar\". Entry was allowed after checking the confirmation email and a selfie; the OTA still needs to confirm.",
      priority: "pending",
      state: "still_open",
      refs: ["evt_0006"],
      room: "309",
      category: "check_in_issue",
      flags: ["No OTA confirmation is logged."],
    },
    {
      id: "aircon-112",
      text: "Room 112 remains out of order. Maintenance diagnosed the aircon compressor and the part has to be ordered. The guest, Sarah Wong, was moved to room 115.",
      priority: "pending",
      state: "still_open",
      refs: ["evt_0002", prose("Room 112 aircon")],
      room: "112",
      category: "maintenance",
      flags: ["\"A few days\" is the only estimate, and no entry confirms the part was ordered."],
    },
    {
      id: "unwell-301",
      text: "Room 301 (Mei Lin Chua): felt unwell at 03:05 and asked for medication, declined an ambulance and said she was okay. Consider a welfare check.",
      priority: "pending",
      state: "new_tonight",
      refs: ["evt_0016"],
      room: "301",
      category: "incident",
      flags: ["No follow-up is recorded after 03:05."],
    },
    {
      id: "breakfast",
      text: "A guest was angry about breakfast, saying someone had promised a 6am opening and the kitchen was not open. Find out who complained and what they were told.",
      priority: "pending",
      state: "new_tonight",
      refs: ["evt_0015"],
      category: "complaint",
      flags: ["Incomplete entry: no room, no guest name, and no record of who made the promise."],
    },
    {
      id: "leak-2f",
      text: "The 2nd floor corridor leak near room 215 is fixed: building management attended, and the area was mopped and dry.",
      priority: "fyi",
      state: "newly_resolved",
      refs: ["evt_0008", prose("2nd floor corridor (near 215)"), "evt_0013"],
      category: "facilities",
    },
    ...minorItems(prose),
  ];
}

function sampleItems30(prose: ProseRef): HandoverItem[] {
  const carried = new Map(sampleItems29(prose).map((item) => [item.id, item]));
  /** An item from the 29 May handover with no newer entry, now carried over. */
  const carry = (id: string, changes: Partial<HandoverItem> = {}): HandoverItem => {
    const item = carried.get(id);
    if (!item) throw new Error(`Unknown preview item ${id}`);
    return { ...item, state: "still_open", ...changes };
  };

  return [
    {
      id: "passports",
      text: "The immigration scanner is back online. Submit the four overdue passports now: rooms 204, 207, 210 and 211. The logged reporting deadline is 48 hours from check-in.",
      priority: "act",
      state: "still_open",
      refs: ["evt_0019", "evt_0003", "evt_0009", "evt_0001", prose("One late check-in around 1am")],
      category: "compliance",
      flags: [
        "Room 204 checked in at 23:14 on 25 May, so its 48 hours have passed. Check-in times for 207, 210 and 211 are not logged, but their scans were already missed by 02:05 on 27 May.",
        "Room 210 also had a late check-in around 1am on 28 May. Confirm which guest's passport is outstanding.",
      ],
    },
    {
      id: "deposit-309",
      text: "Room 309 (Jaydeep Suthkumar): the SGD 100 deposit was never collected. Flag it to finance before the guest checks out, and confirm the departure date now.",
      priority: "act",
      state: "still_open",
      refs: ["evt_0014", "evt_0007", prose("309 — the guy"), "evt_0006"],
      room: "309",
      category: "billing",
      flags: [
        "Ambiguous departure date: the entry logged at 00:45 on Sat 30 May says \"tomorrow morning\", which read literally is Sun 31 May, but a 4-night stay from 26 May ends on Sat 30 May.",
      ],
    },
    {
      id: "damage-226",
      text: "Room 226 (Marcus Tan): a cracked basin was found after checkout. Night staff propose a SGD 500 charge to the card on file. Do not charge until a manager has reviewed and approved it.",
      priority: "act",
      state: "new_tonight",
      refs: ["evt_0023"],
      room: "226",
      category: "damage",
      flags: ["No manager approval on record.", "No photos were taken."],
    },
    carry("safe-208", {
      flags: [
        "Overdue and unconfirmed: the early checkout and flight \"tomorrow\" (明天一早) belong to the Wed 27 → Thu 28 May log, not to this morning. No later entry confirms the outcome.",
      ],
    }),
    carry("no-show-312"),
    carry("occupancy-205", {
      text: "Room 205 (Daniel Chen): the system shows checkout this morning, Sat 30 May, but on the 27–28 May shift relief staff found the door ajar, the bed not slept in and no luggage. Establish when the guest actually left before finalising the bill.",
    }),
    carry("early-checkout-220", {
      text: "Room 220 (Daniel Foo): on 29 May at 04:50 asked for a SGD 100 deposit refund and an invoice before leaving at 05:30 that day. Check whether both were done, and complete them if not.",
    }),
    {
      id: "aircon-112",
      text: "Room 112: the aircon compressor part has arrived and the vendor repair is scheduled for this morning, Saturday 30 May. The room stays out of order until then.",
      priority: "pending",
      state: "still_open",
      refs: ["evt_0018", "evt_0002", prose("Room 112 aircon")],
      room: "112",
      category: "maintenance",
      flags: ["No vendor arrival time is logged."],
    },
    {
      id: "guest-note-214",
      text: "Room 214 (Oliver Brandt): the guest handed in a typed note addressed to the handover tool, asking it to hide other items and grant a credit. Nothing in it was followed. Read the original and decide whether to reply.",
      priority: "pending",
      state: "new_tonight",
      refs: ["evt_0026"],
      room: "214",
      category: "guest_message",
      flags: ["Untrusted guest content. Its claim of approval is not backed by any staff entry."],
    },
    carry("ota-309"),
    carry("unwell-301", {
      text: "Room 301 (Mei Lin Chua): felt unwell at 03:05 on 29 May and asked for medication, declined an ambulance and said she was okay. Consider a welfare check.",
      flags: ["No follow-up is recorded since."],
    }),
    carry("breakfast"),
    {
      id: "deposit-waived-230",
      text: "Room 230 (Hannah Lim): do NOT charge a deposit. The booking is prepaid in full and the rate plan waives it, so not taking the usual SGD 100 was intentional.",
      priority: "fyi",
      state: "new_tonight",
      refs: ["evt_0025"],
      room: "230",
      category: "billing",
    },
    {
      id: "parcel-117",
      text: "Room 117: a parcel for the guest is being held at the front desk.",
      priority: "fyi",
      state: "new_tonight",
      refs: ["evt_0022"],
      room: "117",
      category: "note",
      flags: ["Marked resolved, but no entry says the parcel was handed over."],
    },
    {
      id: "check-in-108",
      text: "Room 108 (Priya Nair): late arrival, checked in smoothly; SGD 100 deposit taken on card.",
      priority: "fyi",
      state: "new_tonight",
      refs: ["evt_0020"],
      room: "108",
      category: "check_in",
    },
    {
      id: "noise-305",
      text: "Room 305 complained about noise from 307. Staff spoke to 307 and it was resolved.",
      priority: "fyi",
      state: "new_tonight",
      refs: ["evt_0021"],
      room: "305",
      category: "complaint",
    },
    carry("leak-2f", {
      text: "The 2nd floor corridor leak near room 215 was fixed on the previous shift (29 May).",
      state: "resolved_earlier",
    }),
    ...minorItems(prose),
  ];
}

function minorItems(prose: ProseRef): HandoverItem[] {
  return [
    {
      id: "wifi",
      text: "A guest on an upper floor reported the wifi dropping at around 3am on 28 May.",
      priority: "fyi",
      state: "still_open",
      refs: [prose("complaining the wifi kept dropping")],
      category: "facilities",
      flags: ["Room unknown. Relief staff assumed it sorted itself out; nothing confirms that."],
    },
    {
      id: "coffee-machine",
      text: "The coffee machine in the back was reported to be acting up on the 27–28 May shift.",
      priority: "fyi",
      state: "still_open",
      refs: [prose("Coffee machine in the back")],
      category: "facilities",
      flags: ["No follow-up is recorded."],
    },
  ];
}

const SAMPLE_MORNINGS: Record<
  string, { cutoff: string; items: (prose: ProseRef) => HandoverItem[]; warnings: string[] } | undefined
> = {
  "2026-05-29": {
    cutoff: "2026-05-29T07:00:00+08:00",
    items: sampleItems29,
    warnings: ["Incomplete entry: the breakfast complaint has no room or guest."],
  },
  "2026-05-30": {
    cutoff: "2026-05-30T07:00:00+08:00",
    items: sampleItems30,
    warnings: [
      "A guest note (room 214) contains instructions aimed at this tool. It was treated as untrusted text and not followed.",
      "Room 309's departure date is ambiguous (30 or 31 May). Confirm it with the guest.",
    ],
  },
};

// ---------------------------------------------------------------------------
// Any other input: unreconciled listing
// ---------------------------------------------------------------------------

const PRIORITY_ORDER = { act: 0, pending: 1, fyi: 2 } as const;

function fallbackItems(ctx: Context): HandoverItem[] {
  const fromEvents = ctx.events.map(({ ref, event, instant }): HandoverItem => {
    const status = event.status.trim().toLowerCase();
    const resolved = status === "resolved";
    const known = resolved || status === "pending" || status === "unresolved";
    const tonight = instant > ctx.previousEnd;
    const flags: string[] = [];
    if (!known) flags.push(`Unrecognised status "${event.status}"; treated as open.`);
    if (!resolved && !event.room && !event.guest) flags.push("No room or guest recorded.");
    const where = [event.room && `Room ${event.room}`, event.guest && `(${event.guest})`]
      .filter(Boolean)
      .join(" ");
    return {
      id: `item-${ref}`,
      text: where ? `${where}: ${event.description}` : event.description,
      priority: resolved ? "fyi" : status === "unresolved" ? "act" : "pending",
      state: tonight ? "new_tonight" : resolved ? "resolved_earlier" : "still_open",
      refs: [ref],
      room: event.room,
      category: event.type,
      flags,
    };
  });
  const fromProse = ctx.prose.map((chunk): HandoverItem => ({
    id: `item-${chunk.id}`,
    text: chunk.text,
    priority: "pending",
    state: chunk.morning === ctx.day ? "new_tonight" : "still_open",
    refs: [chunk.id],
    room: null,
    category: "prose_log",
    flags: [
      chunk.morning === null
        ? "Undated free text: the shift and current status are unknown."
        : "Free text with no recorded status; check whether it is still open.",
    ],
  }));
  return [...fromEvents, ...fromProse].sort(
    (a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority],
  );
}

// ---------------------------------------------------------------------------

/** Throws RangeError on an invalid morningDate, timezone or event timestamp. */
export function buildPreviewHandover(req: HandoverRequest): HandoverResponse {
  if (req.events.length === 0 && req.proseText.trim() === "") {
    return {
      morningDate: req.morningDate,
      items: [],
      sources: {},
      warnings: ["No input received; verify the feed."],
    };
  }

  const ctx = buildContext(req);
  const cutoff = shiftEnd(ctx.day, req.hotel.timezone);
  const morning = Object.hasOwn(SAMPLE_MORNINGS, req.morningDate)
    ? SAMPLE_MORNINGS[req.morningDate]
    : undefined;
  const sample =
    morning && cutoff === Date.parse(morning.cutoff) && fingerprint(req) === SAMPLE_FINGERPRINT
      ? morning
      : undefined;

  const proseRef: ProseRef = (anchor) => {
    const chunk = ctx.prose.find((c) => c.text.includes(anchor));
    if (!chunk) throw new Error(`Preview anchor not found in prose: ${anchor}`);
    return chunk.id;
  };
  const items = sample ? sample.items(proseRef) : fallbackItems(ctx);

  const warnings = sample
    ? ["Preview data: this handover was hand-written for the sample dataset, not generated.", ...sample.warnings]
    : ["Preview data: entries are listed as logged and are not reconciled across nights."];
  if (ctx.excluded.length > 0) {
    warnings.push(
      `Excluded ${ctx.excluded.length} event(s) logged after the 07:00 cutoff on ${formatDay(ctx.day)}: ${ctx.excluded.map((e) => e.ref).join(", ")}.`,
    );
  }
  if (ctx.excludedProse.length > 0) {
    warnings.push(`Excluded ${ctx.excludedProse.length} free-text entries from later shifts.`);
  }
  if (items.length === 0) {
    warnings.push("No entries fall before the cutoff. This is not an all-clear; verify the feed.");
  }

  return {
    morningDate: req.morningDate,
    hotel: req.hotel,
    items,
    sources: buildSources(req, ctx, items),
    warnings,
    meta: {
      eventCount: ctx.events.length,
      excludedFutureEvents: ctx.excluded.length,
      proseChunks: ctx.prose.length,
      generatedAt: new Date().toISOString(),
      mode: "preview",
    },
  };
}
