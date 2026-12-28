import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  getPreviousCalendarDate,
  parseShiftCutoffMs,
  prepareEventWindow,
  type PreparedEventWindow,
} from "~/lib/handover/server/time-window";
import type { FrontDeskEvent } from "~/lib/handover/types";

import data from "../data/events.json";

const events: FrontDeskEvent[] = data.events;
const SGT = "+08:00";
const NEW_YORK = "America/New_York";
const HOUR_MS = 3_600_000;

function makeEvent(id: string, timestamp: string): FrontDeskEvent {
  return {
    id,
    timestamp,
    type: "note",
    room: null,
    guest: null,
    description: id,
    status: "resolved",
  };
}

function idsIn(window: PreparedEventWindow, bucket: "tonight" | "prior"): string[] {
  return window.included.filter((w) => w.bucket === bucket).map((w) => w.event.id);
}

const includedIds = (window: PreparedEventWindow) => window.included.map((w) => w.event.id);
const excludedIds = (window: PreparedEventWindow) => window.excludedFuture.map((e) => e.id);

describe("prepareEventWindow with data/events.json", () => {
  it("splits the feed for the morning of 2026-05-29", () => {
    const window = prepareEventWindow(events, "2026-05-29", SGT);

    expect(window.included).toHaveLength(17);
    expect(window.excludedFuture).toHaveLength(9);
    expect(idsIn(window, "tonight")).toEqual([
      "evt_0012",
      "evt_0013",
      "evt_0015",
      "evt_0016",
      "evt_0017",
    ]);
    expect(window.outOfOrderDetected).toBe(true);
    expect(window.shiftEndIso).toBe("2026-05-29T07:00:00+08:00");
    expect(window.tonightStartIso).toBe("2026-05-28T07:00:00+08:00");
  });

  it("excludes evt_0014, which sits among 29 May events but is dated 30 May", () => {
    const window = prepareEventWindow(events, "2026-05-29", SGT);
    expect(excludedIds(window)).toContain("evt_0014");
    expect(includedIds(window)).not.toContain("evt_0014");
  });

  it("includes evt_0024, logged late in the file, as prior and in time order", () => {
    const window = prepareEventWindow(events, "2026-05-29", SGT);
    expect(idsIn(window, "prior")).toContain("evt_0024");
    const ids = includedIds(window);
    expect(ids.indexOf("evt_0024")).toBe(ids.indexOf("evt_0006") - 1);
  });

  it("includes everything for the morning of 2026-05-30", () => {
    const window = prepareEventWindow(events, "2026-05-30", SGT);
    expect(window.included).toHaveLength(26);
    expect(window.excludedFuture).toEqual([]);
    expect(idsIn(window, "tonight").sort()).toEqual([
      "evt_0014",
      "evt_0018",
      "evt_0019",
      "evt_0020",
      "evt_0021",
      "evt_0022",
      "evt_0023",
      "evt_0025",
      "evt_0026",
    ]);
  });

  it.each(["2026-05-26", "2026-05-29", "2026-05-30"])(
    "treats +08:00 and Asia/Singapore alike on %s",
    (morning) => {
      expect(prepareEventWindow(events, morning, "Asia/Singapore")).toEqual(
        prepareEventWindow(events, morning, SGT),
      );
    },
  );

  it("does not reorder the caller's array", () => {
    const before = structuredClone(events);
    prepareEventWindow(events, "2026-05-29", SGT);
    expect(events).toEqual(before);
  });

  it("handles an empty feed", () => {
    const window = prepareEventWindow([], "2026-05-29", SGT);
    expect(window.included).toEqual([]);
    expect(window.excludedFuture).toEqual([]);
    expect(window.outOfOrderDetected).toBe(false);
  });
});

describe("shift boundaries", () => {
  it("puts exactly 07:00:00 in the shift ending then, and 07:00:00.001 in the future", () => {
    const window = prepareEventWindow(
      [
        makeEvent("at", "2026-05-29T07:00:00+08:00"),
        makeEvent("after", "2026-05-29T07:00:00.001+08:00"),
      ],
      "2026-05-29",
      SGT,
    );
    expect(idsIn(window, "tonight")).toEqual(["at"]);
    expect(excludedIds(window)).toEqual(["after"]);
  });

  it("puts exactly 07:00:00 on the previous morning in the prior shift", () => {
    const window = prepareEventWindow(
      [
        makeEvent("at", "2026-05-28T07:00:00+08:00"),
        makeEvent("after", "2026-05-28T07:00:00.001+08:00"),
      ],
      "2026-05-29",
      SGT,
    );
    expect(idsIn(window, "prior")).toEqual(["at"]);
    expect(idsIn(window, "tonight")).toEqual(["after"]);
  });

  it("compares instants, not local clock text, across offsets", () => {
    const window = prepareEventWindow(
      [
        makeEvent("in", "2026-05-28T23:00:00Z"),
        makeEvent("out", "2026-05-29T06:00:00+07:00"),
        makeEvent("late", "2026-05-29T06:30:00+07:00"),
      ],
      "2026-05-29",
      SGT,
    );
    expect(includedIds(window)).toEqual(["in", "out"]);
    expect(excludedIds(window)).toEqual(["late"]);
  });
});

describe("daylight saving in America/New_York", () => {
  it("has a 23-hour window when clocks spring forward", () => {
    const window = prepareEventWindow([], "2026-03-08", NEW_YORK);
    expect(window.tonightStartIso).toBe("2026-03-07T07:00:00-05:00");
    expect(window.shiftEndIso).toBe("2026-03-08T07:00:00-04:00");
    expect(window.shiftEndMs - window.tonightStartMs).toBe(23 * HOUR_MS);
  });

  it("has a 25-hour window when clocks fall back", () => {
    const window = prepareEventWindow([], "2026-11-01", NEW_YORK);
    expect(window.tonightStartIso).toBe("2026-10-31T07:00:00-04:00");
    expect(window.shiftEndIso).toBe("2026-11-01T07:00:00-05:00");
    expect(window.shiftEndMs - window.tonightStartMs).toBe(25 * HOUR_MS);
  });

  it("resolves offset-less timestamps in skipped and repeated hours", () => {
    const spring = prepareEventWindow(
      [makeEvent("skipped", "2026-03-08T02:30:00")],
      "2026-03-08",
      NEW_YORK,
    );
    expect(spring.included[0].epochMs).toBe(Date.parse("2026-03-08T03:30:00-04:00"));

    const autumn = prepareEventWindow(
      [makeEvent("repeated", "2026-11-01T01:30:00")],
      "2026-11-01",
      NEW_YORK,
    );
    expect(autumn.included[0].epochMs).toBe(Date.parse("2026-11-01T01:30:00-04:00"));
  });
});

describe("invalid input", () => {
  it.each(["2026-02-30", "2026-13-01", "2026-5-29", "29/05/2026", ""])(
    "rejects the date %j",
    (date) => {
      expect(() => prepareEventWindow([], date, SGT)).toThrow(RangeError);
      expect(() => parseShiftCutoffMs(date, SGT)).toThrow(RangeError);
      expect(() => getPreviousCalendarDate(date)).toThrow(RangeError);
    },
  );

  it.each(["Mars/Olympus", "+15:00", "+08:60", "", "  "])("rejects the timezone %j", (zone) => {
    expect(() => prepareEventWindow([], "2026-05-29", zone)).toThrow(RangeError);
  });

  it.each([
    "yesterday",
    "",
    "2026-05-29",
    "2026-02-30T01:00:00+08:00",
    "2026-05-29T24:00:00+08:00",
    "2026-05-29T01:60:00+08:00",
  ])("rejects the timestamp %j", (timestamp) => {
    const run = () => prepareEventWindow([makeEvent("evt_bad", timestamp)], "2026-05-29", SGT);
    expect(run).toThrow(RangeError);
  });

  it("names the event whose timestamp is unreadable", () => {
    const run = () => prepareEventWindow([makeEvent("evt_bad", "yesterday")], "2026-05-29", SGT);
    expect(run).toThrow(/evt_bad/);
  });

  it("steps back over month, leap-day and year boundaries", () => {
    expect(getPreviousCalendarDate("2026-03-01")).toBe("2026-02-28");
    expect(getPreviousCalendarDate("2028-03-01")).toBe("2028-02-29");
    expect(getPreviousCalendarDate("2026-01-01")).toBe("2025-12-31");
  });
});

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

/** Writes an instant as ISO 8601 in the given offset, so equal instants can look different. */
function toIsoWithOffset(epochMs: number, offsetMinutes: number): string {
  const wall = new Date(epochMs + offsetMinutes * 60_000).toISOString().slice(0, -1);
  const total = Math.abs(offsetMinutes);
  const hours = String(Math.floor(total / 60)).padStart(2, "0");
  const minutes = String(total % 60).padStart(2, "0");
  return `${wall}${offsetMinutes < 0 ? "-" : "+"}${hours}:${minutes}`;
}

/** A scenario whose events cluster around the cutoffs, where mistakes would show. */
function scenario({ uniqueTimes }: { uniqueTimes: boolean }) {
  const delta = fc.oneof(
    fc.constantFrom(-1, 0, 1, -24 * HOUR_MS - 1, -24 * HOUR_MS, -24 * HOUR_MS + 1),
    fc.integer({ min: -72 * HOUR_MS, max: 48 * HOUR_MS }),
  );
  const slot = fc.record({
    delta,
    offset: fc.constantFrom(0, 480, -300, 330, -210, 840),
  });
  return fc
    .record({
      timezone: fc.constantFrom("+08:00", "-03:30", "Asia/Singapore", NEW_YORK, "Europe/London"),
      morningDate: fc
        .integer({ min: 0, max: 1460 })
        .map((day) => new Date(Date.UTC(2025, 0, 1 + day)).toISOString().slice(0, 10)),
      slots: uniqueTimes
        ? fc.uniqueArray(slot, { selector: (s) => s.delta, maxLength: 30 })
        : fc.array(slot, { maxLength: 30 }),
    })
    .map(({ timezone, morningDate, slots }) => {
      const cutoff = parseShiftCutoffMs(morningDate, timezone);
      return {
        timezone,
        morningDate,
        events: slots.map((s, i) =>
          makeEvent(`evt_${i}`, toIsoWithOffset(cutoff + s.delta, s.offset)),
        ),
      };
    });
}

describe("properties", () => {
  it("does not depend on input order", async () => {
    await fc.assert(
      fc.property(
        scenario({ uniqueTimes: true }).chain((s) =>
          fc.record({
            original: fc.constant(s),
            shuffled: fc.shuffledSubarray(s.events, {
              minLength: s.events.length,
              maxLength: s.events.length,
            }),
          }),
        ),
        ({ original, shuffled }) => {
          const { events, morningDate, timezone } = original;
          const a = prepareEventWindow(events, morningDate, timezone);
          const b = prepareEventWindow(shuffled, morningDate, timezone);
          expect(b.included).toEqual(a.included);
          expect(new Set(excludedIds(b))).toEqual(new Set(excludedIds(a)));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("never leaks a future event, nor hides a past one", async () => {
    await fc.assert(
      fc.property(scenario({ uniqueTimes: false }), ({ events, morningDate, timezone }) => {
        const window = prepareEventWindow(events, morningDate, timezone);
        for (const { event, epochMs } of window.included) {
          expect(epochMs).toBe(Date.parse(event.timestamp));
          expect(epochMs).toBeLessThanOrEqual(window.shiftEndMs);
        }
        for (const event of window.excludedFuture) {
          expect(Date.parse(event.timestamp)).toBeGreaterThan(window.shiftEndMs);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("orders included events by time", async () => {
    await fc.assert(
      fc.property(scenario({ uniqueTimes: false }), ({ events, morningDate, timezone }) => {
        const { included } = prepareEventWindow(events, morningDate, timezone);
        for (let i = 1; i < included.length; i += 1) {
          expect(included[i - 1].epochMs).toBeLessThanOrEqual(included[i].epochMs);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("accounts for every event exactly once", async () => {
    await fc.assert(
      fc.property(scenario({ uniqueTimes: false }), ({ events, morningDate, timezone }) => {
        const window = prepareEventWindow(events, morningDate, timezone);
        expect(window.included.length + window.excludedFuture.length).toBe(events.length);
        expect([...includedIds(window), ...excludedIds(window)].sort()).toEqual(
          events.map((e) => e.id).sort(),
        );
      }),
      { numRuns: 200 },
    );
  });

  it("tags an included event tonight exactly when it is after the previous cutoff", async () => {
    await fc.assert(
      fc.property(scenario({ uniqueTimes: false }), ({ events, morningDate, timezone }) => {
        const window = prepareEventWindow(events, morningDate, timezone);
        const previousCutoff = parseShiftCutoffMs(getPreviousCalendarDate(morningDate), timezone);
        for (const { epochMs, bucket } of window.included) {
          expect(bucket).toBe(epochMs > previousCutoff ? "tonight" : "prior");
        }
      }),
      { numRuns: 200 },
    );
  });
});
