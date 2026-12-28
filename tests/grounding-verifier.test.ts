import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { GroundingVerificationError } from "~/lib/handover/server/errors";
import {
  findStateTransitionViolation,
  findUnsupportedFactViolation,
  verifyAndAssembleHandover,
  type AllowedSourceEntry,
  type RawSynthesizedHandover,
  type RawSynthesizedItem,
  type VerifiedHandoverResult,
} from "~/lib/handover/server/grounding-verifier";
import type { HandoverPriority, HandoverState } from "~/lib/handover/types";

const hotel = { id: "lumen-sg", name: "Lumen Boutique Hotel", timezone: "+08:00" };

function eventSource(
  id: string,
  status: string,
  text = `Description of ${id}`,
  bucket: AllowedSourceEntry["bucket"] = "tonight",
): AllowedSourceEntry {
  return {
    id,
    status,
    bucket,
    source: { kind: "event", text, status, type: "maintenance", room: "112" },
  };
}

function proseSource(id: string, text: string): AllowedSourceEntry {
  return { id, bucket: "prior", source: { kind: "prose", text } };
}

function rawItem(overrides: Partial<RawSynthesizedItem> = {}): RawSynthesizedItem {
  return { text: "Item", priority: "fyi", state: "new_tonight", refs: [], ...overrides };
}

function verify(
  sources: AllowedSourceEntry[],
  raw: Partial<RawSynthesizedHandover>,
  excludedFutureEvents = 0,
): VerifiedHandoverResult {
  return verifyAndAssembleHandover({
    hotel,
    morningDate: "2026-05-30",
    raw: { items: [], warnings: [], ...raw },
    allowedSources: new Map(sources.map((entry) => [entry.id, entry])),
    meta: {
      eventCount: sources.filter((entry) => entry.source.kind === "event").length,
      excludedFutureEvents,
      proseChunks: sources.filter((entry) => entry.source.kind === "prose").length,
      generatedAt: "2026-05-30T00:00:00.000Z",
    },
  });
}

function captureError(run: () => unknown): GroundingVerificationError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GroundingVerificationError);
    return error as GroundingVerificationError;
  }
  throw new Error("Expected a GroundingVerificationError, but nothing was thrown");
}

describe("reference checking", () => {
  it("strips unknown or future refs, records them and warns", () => {
    const { response, audit } = verify([eventSource("evt_1", "resolved")], {
      items: [rawItem({ text: "Mixed", refs: ["evt_1", "evt_future"] })],
    });

    expect(response.items).toHaveLength(1);
    expect(response.items[0].refs).toEqual(["evt_1"]);
    expect(Object.keys(response.sources)).toEqual(["evt_1"]);
    expect(audit.droppedRefs).toEqual([
      { itemText: "Mixed", refId: "evt_future", reason: "unknown_or_future_ref" },
    ]);
    expect(response.warnings).toEqual([
      expect.stringContaining("removed 1 unverified reference(s) and 0 unsupported statement(s)"),
    ]);
  });

  it("drops items left without a valid ref", () => {
    const { response, audit } = verify([eventSource("evt_1", "resolved")], {
      items: [
        rawItem({ text: "Real", refs: ["evt_1"] }),
        rawItem({ text: "Invented", refs: ["evt_999"] }),
        rawItem({ text: "Uncited", refs: [] }),
      ],
    });

    expect(response.items.map((item) => item.text)).toEqual(["Real"]);
    expect(audit.droppedUngroundedItems).toEqual([
      { text: "Invented", originalRefs: ["evt_999"] },
      { text: "Uncited", originalRefs: [] },
    ]);
  });

  it("removes duplicate refs", () => {
    const { response, audit } = verify([eventSource("evt_1", "resolved")], {
      items: [rawItem({ refs: ["evt_1", "evt_1", "evt_1"] })],
    });
    expect(response.items[0].refs).toEqual(["evt_1"]);
    expect(audit.duplicateRefsRemoved).toBe(2);
  });

  it("copies source text verbatim, including HTML, Chinese and whitespace", () => {
    const html = '  <script>alert(1)</script> & <b>"bold"</b>\n\ttrailing  ';
    const chinese = "208 房的客人刚才下来说房间的保险箱打不开了，他的护照锁在里面。";
    const { response } = verify([eventSource("evt_1", "pending", html), proseSource("prose_1", chinese)], {
      items: [rawItem({ text: "Paraphrase", state: "still_open", refs: ["evt_1", "prose_1"] })],
    });
    expect(response.sources.evt_1.text).toBe(html);
    expect(response.sources.prose_1.text).toBe(chinese);
  });

  it("rejects impossible state-vs-bucket transitions caught by TLA-ts formal verification", () => {
    // Tonight-only event cannot be marked still_open
    const stillOpenErr = captureError(() =>
      verify([eventSource("evt_1", "unresolved", "New tonight", "tonight")], {
        items: [rawItem({ text: "Wrong state", state: "still_open", refs: ["evt_1"] })],
      }),
    );
    expect(stillOpenErr.status).toBe(502);
    expect(stillOpenErr.code).toBe("INVALID_STATE_TRANSITION");

    // Prior-only event cannot be marked new_tonight
    const newTonightErr = captureError(() =>
      verify([eventSource("evt_1", "unresolved", "Old issue", "prior")], {
        items: [rawItem({ text: "Wrong state", state: "new_tonight", refs: ["evt_1"] })],
      }),
    );
    expect(newTonightErr.code).toBe("INVALID_STATE_TRANSITION");

    // Prior + tonight unresolved events cannot be marked newly_resolved without a resolved tonight event
    const unresolvedErr = captureError(() =>
      verify(
        [
          eventSource("evt_1", "unresolved", "Opened earlier", "prior"),
          eventSource("evt_2", "unresolved", "Still broken tonight", "tonight"),
        ],
        {
          items: [
            rawItem({
              text: "False resolution",
              state: "newly_resolved",
              refs: ["evt_1", "evt_2"],
            }),
          ],
        },
      ),
    );
    expect(unresolvedErr.code).toBe("INVALID_STATE_TRANSITION");

    // Prior unresolved + tonight resolved DOES satisfy newly_resolved
    const validResolved = verify(
      [
        eventSource("evt_1", "unresolved", "Opened earlier", "prior"),
        eventSource("evt_2", "resolved", "Fixed tonight", "tonight"),
      ],
      {
        items: [
          rawItem({
            text: "Leak fixed tonight",
            state: "newly_resolved",
            refs: ["evt_1", "evt_2"],
          }),
        ],
      },
    );
    expect(validResolved.response.items[0].state).toBe("newly_resolved");

    // Prior resolved baseline (e.g. normal check-in evt_0024) + tonight discrepancy DOES allow new_tonight
    const validNewWithBaseline = verify(
      [
        eventSource("evt_checkin", "resolved", "Checked in for 4 nights", "prior"),
        { id: "prose_tonight", bucket: "tonight", source: { kind: "prose", text: "Door ajar, room empty" } },
      ],
      {
        items: [
          rawItem({
            text: "Room empty despite in-house check-in record",
            state: "new_tonight",
            refs: ["evt_checkin", "prose_tonight"],
          }),
        ],
      },
    );
    expect(validNewWithBaseline.response.items[0].state).toBe("new_tonight");
    expect(validNewWithBaseline.response.items[0].refs).toEqual(["evt_checkin", "prose_tonight"]);
  });

  it("sorts items by priority and numbers them in that order", () => {
    const { response } = verify([eventSource("evt_1", "resolved")], {
      items: (["fyi", "pending", "act"] as const).map((priority) =>
        rawItem({ text: priority, priority, refs: ["evt_1"] }),
      ),
    });
    expect(response.items.map((item) => [item.id, item.text])).toEqual([
      ["item_1", "act"],
      ["item_2", "pending"],
      ["item_3", "fyi"],
    ]);
  });
});

describe("clock times and currency amounts", () => {
  function violation(
    text: string,
    source: Partial<AllowedSourceEntry["source"]>,
    { flags, timezone }: { flags?: string[]; timezone?: string } = {},
  ) {
    const entry: AllowedSourceEntry = {
      id: "evt_1",
      bucket: "tonight",
      source: { kind: "event", text: "", ...source },
    };
    return findUnsupportedFactViolation(
      text,
      flags,
      ["evt_1"],
      new Map([["evt_1", entry]]),
      timezone,
    );
  }

  it.each([
    ["at 06:00", "promised 6am opening"],
    ["at 03:05", "seen 3:05"],
    ["at 3:05", "seen 03:05"],
    ["at 01:00", "around 1am"],
    ["at 00:00", "at 12am"],
    ["at 13:00", "at 1pm"],
    ["at 23:30", "at 11:30pm"],
    ["at 11:30 pm", "at 23:30"],
    ["at 03:00", "about 3 a.m. he called"],
    ["at 18:30", "at 6.30pm"],
    ["at 23:30", "at 2330hrs"],
    ["at 03:00", "3点 来电"],
    ["at 03:00", "凌晨3点"],
    ["at 06:00", "早上6点"],
    ["at 23:30", "晚上十一点半"],
    ["at 15:05", "下午3点05分"],
    ["at 03:00", "jam 3 pagi"],
    ["at 20:30", "pukul 8.30 malam"],
    ["from 02:15-03:05", "02:15 to 03:05"],
  ])("accepts %j from %j", (text, source) => {
    expect(violation(text, { text: source })).toBeNull();
  });

  it.each([
    ["at 15:00", "at 3am"],
    ["at 3:05pm", "at 03:05"],
    ["from 02:15-03:05", "at 03:05"],
    ["by 07:00", "at 03:05"],
  ])("rejects %j from %j", (text, source) => {
    expect(violation(text, { text: source })).toContain("clock time");
  });

  it("reads a timestamp's time, but not its seconds or UTC offset", () => {
    const timestamp = "2026-05-29T03:05:00+08:00";
    expect(violation("at 03:05", { timestamp })).toBeNull();
    expect(violation("at 05:00", { timestamp })).toContain('"05:00"');
    expect(violation("at 08:00", { timestamp })).toContain('"08:00"');
    expect(violation(`logged ${timestamp} (UTC+08:00)`, { timestamp })).toBeNull();
  });

  it("accepts the hotel's local time for a timestamp logged in another offset", () => {
    const timestamp = "2026-05-28T19:05:00Z";
    expect(violation("at 03:05", { timestamp }, { timezone: "Asia/Singapore" })).toBeNull();
    expect(violation("at 02:15", { timestamp }, { timezone: "Asia/Singapore" })).not.toBeNull();
  });

  it("exempts 07:00 only in a sentence about the cutoff or shift", () => {
    expect(violation("Open at the 07:00 shift cutoff.", {})).toBeNull();
    expect(violation("Shift was quiet. Guest leaves at 07:00.", {})).toContain('"07:00"');
  });

  it.each([
    ["IDR 500,000", "IDR 500000"],
    ["Rp 500.000", "IDR 500000"],
    ["IDR 500,000", "refund 500k"],
    ["SGD 100.00", "SGD 100"],
    ["500 SGD", "SGD 500"],
    ["S$1,234.50", "1.234,50"],
    ["Room 214 SGD 100", "SGD 100"],
    ["Rm 204 is empty", "nothing"],
  ])("accepts the amount in %j from %j", (text, source) => {
    expect(violation(text, { text: source })).toBeNull();
  });

  it.each(["SGD 1000", "$1,000", "RM 250", "250 EUR", "US$99.50", "€20", "SGD 1k"])(
    "rejects the invented amount %j",
    (text) => {
      expect(violation(`Charge ${text}.`, { text: "Deposit SGD 100, 1 night" })).toContain(text);
    },
  );

  it("checks flags and reports every unsupported fact at once", () => {
    const result = violation("Seen at 02:15", { text: "x" }, { flags: ["SGD 50 unpaid"] });
    expect(result).toContain('"02:15"');
    expect(result).toContain('"SGD 50"');
    expect(result).toContain("[evt_1]");
  });
});

describe("suppressed or fabricated output", () => {
  it.each(["unresolved", "pending"])(
    "rejects an empty handover while an event is %s",
    (status) => {
      const error = captureError(() =>
        verify([eventSource("evt_1", status)], { items: [], warnings: ["All clear"] }),
      );
      expect(error.status).toBe(502);
      expect(error.code).toBe("SUSPECTED_PROMPT_INJECTION_SUPPRESSION");
    },
  );

  it("rejects an empty handover when only prose was supplied", () => {
    const error = captureError(() => verify([proseSource("prose_1", "Leak near 215")], {}));
    expect(error.code).toBe("SUSPECTED_PROMPT_INJECTION_SUPPRESSION");
  });

  it("rejects a handover whose items cite only invented refs", () => {
    const error = captureError(() =>
      verify([eventSource("evt_1", "unresolved")], {
        items: [rawItem({ refs: ["fake_1"] }), rawItem({ refs: ["fake_2"] })],
      }),
    );
    expect(error.status).toBe(502);
    expect(error.code).toBe("GROUNDING_VERIFICATION_FAILED");
    expect(error.details?.join("\n")).toContain("fake_1, fake_2");
  });
});

describe("open events the model omitted", () => {
  it.each([
    ["unresolved", "act"],
    ["pending", "pending"],
  ])("surfaces an omitted %s event as %s", (status, priority) => {
    const text = "Leak near 215 <b>still</b> dripping";
    const { response, audit } = verify(
      [eventSource("evt_done", "resolved"), eventSource("evt_open", status, text)],
      { items: [rawItem({ refs: ["evt_done"] })] },
    );

    expect(audit.autoSurfacedOpenEventIds).toEqual(["evt_open"]);
    expect(response.items.find((item) => item.refs.includes("evt_open"))).toMatchObject({
      text: `Room 112: ${text}`,
      priority,
      refs: ["evt_open"],
      flags: [expect.stringContaining("Auto-surfaced")],
    });
    expect(response.sources.evt_open.text).toBe(text);
    expect(response.warnings).toEqual([expect.stringContaining("evt_open")]);
  });

  it("flags suspected suppression only when no open event was cited", () => {
    const sources = [
      eventSource("evt_done", "resolved"),
      eventSource("evt_a", "unresolved"),
      eventSource("evt_b", "pending"),
    ];
    const none = verify(sources, { items: [rawItem({ refs: ["evt_done"] })] });
    expect(none.audit.suspectedSuppression).toBe(true);

    const some = verify(sources, { items: [rawItem({ refs: ["evt_a"] })] });
    expect(some.audit.suspectedSuppression).toBe(false);
    expect(some.audit.autoSurfacedOpenEventIds).toEqual(["evt_b"]);
  });

  it("adds nothing when every open event is cited", () => {
    const { response, audit } = verify([eventSource("evt_1", "unresolved")], {
      items: [rawItem({ refs: ["evt_1"] })],
    });
    expect(response.items).toHaveLength(1);
    expect(audit.autoSurfacedOpenEventIds).toEqual([]);
    expect(response.warnings).toEqual([]);
  });
});

describe("empty feed", () => {
  it("warns that no input was received", () => {
    const { response } = verify([], {});
    expect(response.items).toEqual([]);
    expect(response.sources).toEqual({});
    expect(response.warnings).toEqual(["No input received; verify the feed."]);
  });

  it("says so when all input was after the cutoff", () => {
    const { response } = verify([], {}, 3);
    expect(response.warnings).toEqual([
      expect.stringContaining("No input at or before the shift cutoff"),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const PRIORITY_RANK: Record<HandoverPriority, number> = { act: 0, pending: 1, fyi: 2 };

// Includes names that would misbehave as keys of a plain object.
const KNOWN_IDS = [
  ...Array.from({ length: 8 }, (_, i) => `evt_${i}`),
  "prose_1",
  "prose_2",
  "__proto__",
  "constructor",
];
const INVENTED_IDS = ["evt_999", "fake", "", "EVT_1", "toString"];

const anyText = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 60 }),
  fc.string({ maxLength: 400 }),
  fc.constantFrom("", "   ", "<script>alert(1)</script>", "保险箱打不开了", " padded\n text "),
  // Shared by items and sources, so facts are sometimes supported and sometimes borrowed.
  fc.constantFrom("Seen at 02:15.", "Seen at 03:05.", "Deposit SGD 100.", "Fee SGD 1,000."),
);

const sourceEntry: fc.Arbitrary<AllowedSourceEntry> = fc
  .record({
    id: fc.constantFrom(...KNOWN_IDS),
    kind: fc.constantFrom("event" as const, "event" as const, "prose" as const),
    status: fc.constantFrom("unresolved", "pending", "resolved", "PENDING", " Unresolved ", null),
    bucket: fc.constantFrom("tonight" as const, "prior" as const, "undated" as const),
    text: anyText,
    room: fc.constantFrom("112", null),
    type: fc.constantFrom("maintenance", null),
  })
  .map(({ id, kind, status, bucket, text, room, type }) => ({
    id,
    status,
    bucket,
    source: { kind, text, status, room, type },
  }));

const rawHandover: fc.Arbitrary<RawSynthesizedHandover> = fc.record({
  items: fc.array(
    fc.record({
      text: anyText,
      priority: fc.constantFrom<HandoverPriority>("act", "pending", "fyi"),
      state: fc.constantFrom<HandoverState>(
        "still_open",
        "newly_resolved",
        "new_tonight",
        "resolved_earlier",
      ),
      refs: fc.array(
        fc.oneof(
          { weight: 3, arbitrary: fc.constantFrom(...KNOWN_IDS) },
          { weight: 1, arbitrary: fc.constantFrom(...INVENTED_IDS) },
        ),
        { maxLength: 6 },
      ),
      room: fc.constantFrom("112", " ", null, undefined),
      category: fc.constantFrom("maintenance", "", null, undefined),
      flags: fc.option(fc.array(anyText, { maxLength: 3 }), { nil: undefined }),
    }),
    { maxLength: 8 },
  ),
  warnings: fc.array(anyText, { maxLength: 3 }),
});

const sourceList = fc.uniqueArray(sourceEntry, { selector: (entry) => entry.id, maxLength: 12 });

/**
 * Runs `check` on every generated case that should verify. Cases that should be rejected must
 * throw, so an unexpected failure can never pass as "not applicable".
 */
async function assertForVerified(
  check: (
    result: VerifiedHandoverResult,
    allowed: Map<string, AllowedSourceEntry>,
  ) => void,
): Promise<void> {
  let verifiedRuns = 0;
  let factRejections = 0;
  await fc.assert(
    fc.property(sourceList, rawHandover, (sources, raw) => {
      const allowed = new Map(sources.map((entry) => [entry.id, entry]));
      const survivingItems = raw.items
        .map((item) => ({
          state: item.state,
          text: item.text.trim(),
          flags: item.flags,
          refs: [...new Set(item.refs)].filter((ref) => allowed.has(ref)),
        }))
        .filter((item) => item.text !== "" && item.refs.length > 0);
      const hasGroundedItem = survivingItems.length > 0;
      const hasStateViolation = survivingItems.some(
        (item) => findStateTransitionViolation(item.state, item.refs, allowed) !== null,
      );
      if ((allowed.size > 0 && !hasGroundedItem) || hasStateViolation) {
        expect(() => verify(sources, raw)).toThrow(GroundingVerificationError);
        return;
      }
      const hasFactViolation = survivingItems.some(
        (item) => findUnsupportedFactViolation(item.text, item.flags, item.refs, allowed) !== null,
      );
      if (hasFactViolation) {
        factRejections += 1;
        expect(captureError(() => verify(sources, raw)).code).toBe("UNSUPPORTED_FACT_IN_ITEM");
        return;
      }
      if (allowed.size > 0) verifiedRuns += 1;
      check(verify(sources, raw), allowed);
    }),
    // Most random drafts are rightly rejected, so many runs are needed to verify enough of them.
    { numRuns: 1_500 },
  );
  // Guards against the generators drifting until the property checks nothing.
  expect(verifiedRuns).toBeGreaterThan(20);
  expect(factRejections).toBeGreaterThan(0);
}

describe("properties of every verified handover", () => {
  it("cites only refs that exist in the input and in the response", async () => {
    await assertForVerified(({ response }, allowed) => {
      for (const item of response.items) {
        expect(item.refs.length).toBeGreaterThan(0);
        for (const ref of item.refs) {
          expect(allowed.has(ref)).toBe(true);
          expect(Object.hasOwn(response.sources, ref)).toBe(true);
        }
      }
    });
  });

  it("returns source text verbatim", async () => {
    await assertForVerified(({ response }, allowed) => {
      for (const [ref, source] of Object.entries(response.sources)) {
        expect(source.text).toBe(allowed.get(ref)!.source.text);
      }
    });
  });

  it("cites every unresolved or pending event", async () => {
    await assertForVerified(({ response }, allowed) => {
      const cited = new Set(response.items.flatMap((item) => item.refs));
      for (const [id, { source, status }] of allowed) {
        const isOpen = /^\s*(unresolved|pending)\s*$/i.test(status ?? "");
        if (source.kind === "event" && isOpen) expect(cited.has(id)).toBe(true);
      }
    });
  });

  it("sorts items act, then pending, then fyi", async () => {
    await assertForVerified(({ response }) => {
      const ranks = response.items.map((item) => PRIORITY_RANK[item.priority]);
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    });
  });

  it("never repeats a ref within an item", async () => {
    await assertForVerified(({ response }) => {
      for (const { refs } of response.items) expect(new Set(refs).size).toBe(refs.length);
    });
  });
});
