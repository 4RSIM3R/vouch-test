/** Shift windows: a shift ends at 07:00 on `morningDate` in the hotel's own timezone. */

import type { FrontDeskEvent } from "../types";

const SHIFT_END_HOUR = 7;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export type EventBucket = "tonight" | "prior";

export interface WindowedEvent {
  event: FrontDeskEvent;
  epochMs: number;
  bucket: EventBucket;
}

export interface PreparedEventWindow {
  morningDate: string;
  previousMorningDate: string;
  /** 07:00 on `morningDate`, hotel time. Inclusive. */
  shiftEndMs: number;
  /** Carries the hotel's offset, e.g. "2026-05-30T07:00:00+08:00". */
  shiftEndIso: string;
  /** 07:00 on `previousMorningDate`, hotel time. Exclusive: that instant belongs to the shift before. */
  tonightStartMs: number;
  tonightStartIso: string;
  /** Ascending by time; ties keep input order. */
  included: WindowedEvent[];
  excludedFuture: FrontDeskEvent[];
  outOfOrderDetected: boolean;
}

/** Epoch ms of a calendar date's midnight as if it were UTC. */
export function parseCalendarDate(isoDate: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (match) {
    const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    // Date.UTC rolls impossible dates over (30 Feb -> 2 Mar), so check the round trip.
    if (new Date(ms).toISOString().slice(0, 10) === isoDate) return ms;
  }
  throw new RangeError(`Invalid calendar date "${isoDate}": expected YYYY-MM-DD`);
}

export function isValidCalendarDate(isoDate: string): boolean {
  try {
    parseCalendarDate(isoDate);
    return true;
  } catch {
    return false;
  }
}

/** True for "Z", a strict "±HH:MM" UTC offset (up to ±14:59), or an IANA timezone name. */
export function isValidTimezone(timezone: string): boolean {
  if (timezone === "Z") return true;
  if (/^[+-]\d{2}:\d{2}$/.test(timezone)) {
    try {
      return parseFixedOffset(timezone) !== null;
    } catch {
      return false;
    }
  }
  // Some runtimes let Intl accept loose offsets such as "+08"; only names may reach it.
  if (!/^[A-Za-z]/.test(timezone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Minutes east of UTC, or null if `value` is not a fixed offset. */
function parseFixedOffset(value: string): number | null {
  if (/^z$/i.test(value)) return 0;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59) throw new RangeError(`Invalid UTC offset "${value}"`);
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

/** Returns the zone's offset from UTC, in ms, at a given instant. */
type OffsetLookup = (epochMs: number) => number;

function createOffsetLookup(timezone: string): OffsetLookup {
  const zone = timezone.trim();
  const fixed = parseFixedOffset(zone);
  if (fixed !== null) return () => fixed * MINUTE_MS;

  let formatter: Intl.DateTimeFormat;
  try {
    if (!zone) throw new RangeError("empty");
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    throw new RangeError(
      `Invalid timezone "${timezone}": expected a UTC offset such as "+08:00" or an IANA name such as "Asia/Singapore"`,
    );
  }

  return (epochMs) => {
    const parts: Record<string, number> = {};
    for (const { type, value } of formatter.formatToParts(epochMs)) parts[type] = Number(value);
    const wallMs = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    return wallMs - Math.floor(epochMs / 1000) * 1000;
  };
}

/** Converts a local wall-clock time, encoded as if it were UTC, to the real instant. */
function wallTimeToEpoch(wallMs: number, offsetAt: OffsetLookup): number {
  // Sampling a day either side sees both offsets around any DST change.
  const before = wallMs - offsetAt(wallMs - DAY_MS);
  const after = wallMs - offsetAt(wallMs + DAY_MS);
  // Repeated hour: the first occurrence wins. Skipped hour: neither matches, so it moves forward.
  for (const candidate of [before, after]) {
    if (candidate + offsetAt(candidate) === wallMs) return candidate;
  }
  return before;
}

function cutoffMs(date: string, offsetAt: OffsetLookup): number {
  return wallTimeToEpoch(parseCalendarDate(date) + SHIFT_END_HOUR * 60 * MINUTE_MS, offsetAt);
}

/** Formats an instant as ISO 8601 in the hotel's offset. */
function formatLocalIso(epochMs: number, offsetAt: OffsetLookup): string {
  const offsetMs = offsetAt(epochMs);
  const total = Math.round(Math.abs(offsetMs) / MINUTE_MS);
  const hours = String(Math.floor(total / 60)).padStart(2, "0");
  const minutes = String(total % 60).padStart(2, "0");
  const wall = new Date(epochMs + offsetMs).toISOString().slice(0, 19);
  return `${wall}${offsetMs < 0 ? "-" : "+"}${hours}:${minutes}`;
}

/** "HH:MM" on the hotel's clock for a timestamp with an offset, or null if it is unreadable. */
export function toHotelClockTime(timestamp: string, timezone: string): string | null {
  const epochMs = Date.parse(timestamp);
  if (Number.isNaN(epochMs)) return null;
  return formatLocalIso(epochMs, createOffsetLookup(timezone)).slice(11, 16);
}

/** Epoch ms of 07:00 on `morningDate` in `timezone`. Throws RangeError if either is invalid. */
export function parseShiftCutoffMs(morningDate: string, timezone: string): number {
  return cutoffMs(morningDate, createOffsetLookup(timezone));
}

/** "2026-03-01" -> "2026-02-28". Throws RangeError if the date is invalid. */
export function getPreviousCalendarDate(isoDate: string): string {
  return new Date(parseCalendarDate(isoDate) - DAY_MS).toISOString().slice(0, 10);
}

/**
 * Parsed by hand because `Date.parse` reads a timestamp without an offset in the server's
 * timezone. Such timestamps are taken as hotel time instead.
 */
function parseEventTimestamp(event: FrontDeskEvent, offsetAt: OffsetLookup): number {
  const match =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      event.timestamp.trim(),
    );
  if (match) {
    const [, date, hour, minute, second = "0", fraction = "", offset] = match;
    if (Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60) {
      let dayStartMs: number;
      try {
        dayStartMs = parseCalendarDate(date);
      } catch {
        throw new RangeError(`Event "${event.id}" has an invalid timestamp "${event.timestamp}"`);
      }
      const wallMs =
        dayStartMs +
        ((Number(hour) * 60 + Number(minute)) * 60 + Number(second)) * 1000 +
        Number(fraction.slice(0, 3).padEnd(3, "0"));
      const fixed = offset ? parseFixedOffset(offset) : null;
      return fixed === null ? wallTimeToEpoch(wallMs, offsetAt) : wallMs - fixed * MINUTE_MS;
    }
  }
  throw new RangeError(`Event "${event.id}" has an invalid timestamp "${event.timestamp}"`);
}

/**
 * Sorts events by time and splits them at the shift boundaries.
 * Throws RangeError on an unreadable timestamp rather than silently dropping the event.
 */
export function prepareEventWindow(
  events: FrontDeskEvent[],
  morningDate: string,
  timezone: string,
): PreparedEventWindow {
  const offsetAt = createOffsetLookup(timezone);
  const previousMorningDate = getPreviousCalendarDate(morningDate);
  const shiftEndMs = cutoffMs(morningDate, offsetAt);
  const tonightStartMs = cutoffMs(previousMorningDate, offsetAt);

  const timed = events.map((event, index) => ({
    event,
    index,
    epochMs: parseEventTimestamp(event, offsetAt),
  }));
  const outOfOrderDetected = timed.some(
    ({ epochMs }, i) => i > 0 && epochMs < timed[i - 1].epochMs,
  );
  timed.sort((a, b) => a.epochMs - b.epochMs || a.index - b.index);

  const included: WindowedEvent[] = [];
  const excludedFuture: FrontDeskEvent[] = [];
  for (const { event, epochMs } of timed) {
    if (epochMs > shiftEndMs) excludedFuture.push(event);
    else included.push({ event, epochMs, bucket: epochMs > tonightStartMs ? "tonight" : "prior" });
  }

  return {
    morningDate,
    previousMorningDate,
    shiftEndMs,
    shiftEndIso: formatLocalIso(shiftEndMs, offsetAt),
    tonightStartMs,
    tonightStartIso: formatLocalIso(tonightStartMs, offsetAt),
    included,
    excludedFuture,
    outOfOrderDetected,
  };
}
