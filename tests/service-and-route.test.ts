import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigurationError, GenerationError } from "~/lib/handover/server/errors";
import { generateHandover } from "~/lib/handover/server/service";
import type { HandoverSynthesizer } from "~/lib/handover/server/synthesizer";
import type { HandoverRequest } from "~/lib/handover/types";
import { action, loader } from "~/routes/handover";

const SAMPLE_HOTEL = {
  id: "lumen-sg",
  name: "Lumen Boutique Hotel",
  timezone: "+08:00",
};

function makeRequest(overrides: Partial<HandoverRequest> = {}): HandoverRequest {
  return {
    hotel: SAMPLE_HOTEL,
    morningDate: "2026-05-30",
    events: [
      {
        id: "evt_001",
        timestamp: "2026-05-30T01:00:00+08:00",
        type: "maintenance",
        room: "112",
        guest: null,
        description: "Aircon leaking <script>alert(1)</script>.",
        status: "unresolved",
      },
      {
        id: "evt_future",
        timestamp: "2026-05-30T08:00:00+08:00",
        type: "note",
        room: "101",
        guest: null,
        description: "Future event after 07:00 cutoff.",
        status: "unresolved",
      },
    ],
    proseText:
      "## Night of Fri 29 May → morning Sat 30 May\n\n- 208 房保险箱打不开，护照锁在里面。\n",
    ...overrides,
  };
}

function makeHttpRequest(body: unknown, method = "POST"): Request {
  return new Request("http://localhost/handover", {
    method,
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function callAction(body: unknown, method = "POST") {
  return action({
    request: makeHttpRequest(body, method),
    params: {},
    context: {},
    url: new URL("http://localhost/handover"),
    pattern: "/handover",
  } as unknown as Parameters<typeof action>[0]);
}

describe("generateHandover service pipeline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns deterministic empty-feed warning without calling the synthesizer", async () => {
    const synth: HandoverSynthesizer = {
      synthesize: vi.fn(),
    };
    const res = await generateHandover(
      makeRequest({ events: [], proseText: "   " }),
      { synthesizer: synth },
    );

    expect(synth.synthesize).not.toHaveBeenCalled();
    expect(res.items).toEqual([]);
    expect(res.sources).toEqual({});
    expect(res.warnings).toContain("No input received; verify the feed.");
  });

  it("returns cutoff warning when every supplied entry is strictly after 07:00", async () => {
    const synth: HandoverSynthesizer = {
      synthesize: vi.fn(),
    };
    const res = await generateHandover(
      makeRequest({
        morningDate: "2026-05-29",
        proseText: "",
      }),
      { synthesizer: synth },
    );

    expect(synth.synthesize).not.toHaveBeenCalled();
    expect(res.items).toEqual([]);
    expect(res.meta?.excludedFutureEvents).toBe(2);
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  it("excludes future events, preserves verbatim sources, and repairs a bad first draft", async () => {
    const synthesize = vi
      .fn<HandoverSynthesizer["synthesize"]>()
      // Attempt 1: tries to cite only a hallucinated/future ref -> triggers repair retry!
      .mockResolvedValueOnce({
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 40 },
        raw: {
          items: [
            {
              text: "Invented future claim",
              priority: "act",
              state: "new_tonight",
              refs: ["evt_future"],
              room: "101",
              category: "note",
              flags: [],
            },
          ],
          warnings: [],
        },
      })
      // Attempt 2: returns valid grounded handover
      .mockResolvedValueOnce({
        model: "mock-model",
        usage: { inputTokens: 120, outputTokens: 80 },
        raw: {
          items: [
            {
              text: "Dispatch maintenance to Room 112 for leaking aircon.",
              priority: "act",
              state: "new_tonight",
              refs: ["evt_001"],
              room: "112",
              category: "maintenance",
              flags: [],
            },
            {
              text: "Open locked safe in Room 208 (passport inside).",
              priority: "act",
              state: "new_tonight",
              refs: ["prose_1"],
              room: "208",
              category: "guest_assistance",
              flags: [],
            },
          ],
          warnings: [],
        },
      });

    const res = await generateHandover(makeRequest(), {
      synthesizer: { synthesize },
      maxRepairAttempts: 1,
    });

    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(synthesize.mock.calls[0][0].events.map((e) => e.event.id)).toEqual(["evt_001"]);
    expect(synthesize.mock.calls[1][0].repairFeedback).toBeTruthy();
    expect(res.items).toHaveLength(2);
    expect(res.sources.evt_001?.text).toBe("Aircon leaking <script>alert(1)</script>.");
    expect(res.sources.prose_1?.text).toBe("208 房保险箱打不开，护照锁在里面。");
    expect(res.sources.evt_future).toBeUndefined();
  });

  it("throws non-success error when repair attempts still fail grounding", async () => {
    const synth: HandoverSynthesizer = {
      synthesize: vi.fn().mockResolvedValue({
        model: "mock-model",
        raw: { items: [], warnings: [] },
      }),
    };

    await expect(
      generateHandover(makeRequest(), { synthesizer: synth, maxRepairAttempts: 1 }),
    ).rejects.toMatchObject({
      status: 502,
      code: "SUSPECTED_PROMPT_INJECTION_SUPPRESSION",
    });
    expect(synth.synthesize).toHaveBeenCalledTimes(2);
  });

  it("disambiguates duplicate event IDs with #2 suffix and emits a warning", async () => {
    const req = makeRequest({
      proseText: "",
      events: [
        {
          id: "evt_dup",
          timestamp: "2026-05-30T01:00:00+08:00",
          type: "maintenance",
          room: "112",
          guest: null,
          description: "First event",
          status: "unresolved",
        },
        {
          id: "evt_dup",
          timestamp: "2026-05-30T02:00:00+08:00",
          type: "complaint",
          room: "113",
          guest: null,
          description: "Second event with colliding ID",
          status: "unresolved",
        },
      ],
    });
    const synth: HandoverSynthesizer = {
      synthesize: vi.fn().mockResolvedValue({
        model: "mock-model",
        raw: {
          items: [
            {
              text: "First issue",
              priority: "act",
              state: "new_tonight",
              refs: ["evt_dup"],
              room: "112",
              category: "maintenance",
              flags: [],
            },
            {
              text: "Second issue",
              priority: "act",
              state: "new_tonight",
              refs: ["evt_dup#2"],
              room: "113",
              category: "complaint",
              flags: [],
            },
          ],
          warnings: [],
        },
      }),
    };

    const res = await generateHandover(req, { synthesizer: synth });
    expect(res.sources.evt_dup?.text).toBe("First event");
    expect(res.sources["evt_dup#2"]?.text).toBe("Second event with colliding ID");
    expect(res.warnings.some((w) => w.includes("reused an existing source ID"))).toBe(true);
  });

  it("propagates provider and configuration errors without disguising them as empty handovers", async () => {
    const missingKeySynth: HandoverSynthesizer = {
      synthesize: vi.fn().mockRejectedValue(new ConfigurationError("Missing key")),
    };
    await expect(
      generateHandover(makeRequest(), { synthesizer: missingKeySynth }),
    ).rejects.toMatchObject({ status: 503, code: "MISSING_API_KEY" });

    const upstreamFailSynth: HandoverSynthesizer = {
      synthesize: vi.fn().mockRejectedValue(new GenerationError("Upstream failed")),
    };
    await expect(
      generateHandover(makeRequest(), { synthesizer: upstreamFailSynth }),
    ).rejects.toMatchObject({ status: 502, code: "LLM_REQUEST_FAILED" });
  });
});

describe("POST /handover route contract", () => {
  const originalKey = process.env.ANTHROPIC_API_KEY;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  });

  it("rejects GET with 405 Method Not Allowed", async () => {
    const res = loader();
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    const json = await res.json();
    expect(json.code).toBe("METHOD_NOT_ALLOWED");
  });

  it("rejects malformed JSON with 400 INVALID_JSON", async () => {
    const res = await callAction("{not valid json");

    expect(res.status).toBe(400);
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    const json = await res.json();
    expect(json.code).toBe("INVALID_JSON");
  });

  it("rejects impossible calendar dates, missing offsets, and bad field types with 400", async () => {
    const res = await callAction({
      hotel: { id: "lumen-sg", name: "Lumen", timezone: "+99:00", rooms: 1.5 },
      morningDate: "2026-02-30",
      events: [
        {
          id: "evt_1",
          timestamp: "2026-05-30T01:00:00",
          type: "note",
          room: null,
          guest: null,
          description: "Missing offset",
          status: "resolved",
        },
      ],
      proseText: 123,
    });

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe("VALIDATION_ERROR");
    expect(json.details.length).toBeGreaterThanOrEqual(4);
  });

  it("returns 200 with empty-feed warning on empty valid payload even without API key", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const res = await callAction({
      hotel: SAMPLE_HOTEL,
      events: [],
      proseText: "",
      morningDate: "2026-05-30",
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.morningDate).toBe("2026-05-30");
    expect(json.items).toEqual([]);
    expect(json.warnings).toContain("No input received; verify the feed.");
  });

  it("returns 503 (never 200 empty handover) when ANTHROPIC_API_KEY is missing on non-empty input", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const res = await callAction(makeRequest());

    expect(res.status).toBe(503);
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
    const json = await res.json();
    expect(json.code).toBe("MISSING_API_KEY");
    expect(json.items).toBeUndefined();
  });
});
