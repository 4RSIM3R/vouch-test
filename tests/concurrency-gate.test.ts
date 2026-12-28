import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createConcurrencyGate,
  type ConcurrencyGateOptions,
} from "../app/lib/handover/server/concurrency-gate";
import { generateHandover } from "../app/lib/handover/server/service";
import {
  AnthropicHandoverSynthesizer,
  type HandoverSynthesizer,
  type SynthesizerInput,
} from "../app/lib/handover/server/synthesizer";
import type { HandoverRequest } from "../app/lib/handover/types";
import { action } from "../app/routes/handover";

const OVERLOADED = { status: 503, code: "OVERLOADED", retryable: true };
const ABORTED = { status: 499, code: "REQUEST_ABORTED", retryable: false };

/** Lets every already-settled promise chain run. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A gate plus tasks that finish only when told to. */
function setUp(options: ConcurrencyGateOptions) {
  const gate = createConcurrencyGate(options);
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const submit = (name: string, signal?: AbortSignal) =>
    gate.run(() => {
      started.push(name);
      return new Promise<string>((resolve) => finish.set(name, () => resolve(name)));
    }, signal);
  return { gate, started, submit, finish: (name: string) => finish.get(name)!() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("createConcurrencyGate", () => {
  it("starts waiters in strict FIFO order, and new arrivals cannot overtake them", async () => {
    const { gate, started, submit, finish } = setUp({ maxConcurrent: 2, maxQueued: 10 });
    const runs = ["a", "b", "c", "d", "e"].map((name) => submit(name));
    expect(started).toEqual(["a", "b"]);
    expect(gate.queuedCount).toBe(3);

    // Finish out of order: the queue order must still hold.
    finish("b");
    await flush();
    expect(started).toEqual(["a", "b", "c"]);
    runs.push(submit("late"));
    for (const name of ["a", "c", "d", "e", "late"]) {
      finish(name);
      await flush();
    }

    expect(started).toEqual(["a", "b", "c", "d", "e", "late"]);
    const results = await Promise.all(runs);
    expect(results.map(({ value }) => value)).toEqual(started);
    expect(results[0].queueWaitMs).toBe(0);
    expect(gate).toMatchObject({ activeCount: 0, queuedCount: 0 });
  });

  it("reaches but never exceeds the concurrency cap", async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 3, maxQueued: 50 });
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        gate.run(async () => {
          peak = Math.max(peak, ++running);
          expect(gate.activeCount).toBeLessThanOrEqual(3);
          await new Promise((resolve) => setTimeout(resolve, index % 3));
          running--;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(gate).toMatchObject({ activeCount: 0, queuedCount: 0 });
  });

  it("fails fast with 503 OVERLOADED when the queue is full", async () => {
    const { gate, started, submit, finish } = setUp({ maxConcurrent: 1, maxQueued: 1 });
    const first = submit("a");
    const second = submit("b");
    await expect(submit("c")).rejects.toMatchObject(OVERLOADED);
    expect(gate).toMatchObject({ activeCount: 1, queuedCount: 1 });

    finish("a");
    await first;
    await flush();
    finish("b");
    await second;
    expect(started).toEqual(["a", "b"]);
  });

  it("drops an aborted waiter at once, never runs it, and serves the next one", async () => {
    const { gate, started, submit, finish } = setUp({ maxConcurrent: 1, maxQueued: 5 });
    const controller = new AbortController();
    const first = submit("a");
    const aborted = submit("b", controller.signal);
    const third = submit("c");

    controller.abort();
    expect(gate.queuedCount).toBe(1);
    await expect(aborted).rejects.toMatchObject(ABORTED);

    finish("a");
    await first;
    await flush();
    finish("c");
    await third;
    expect(started).toEqual(["a", "c"]);
    expect(gate.activeCount).toBe(0);
  });

  it("rejects an already aborted request without taking a slot", async () => {
    const { gate, started, submit } = setUp({ maxConcurrent: 1, maxQueued: 5 });
    await expect(submit("a", AbortSignal.abort())).rejects.toMatchObject(ABORTED);
    expect(started).toEqual([]);
    expect(gate.activeCount).toBe(0);
  });

  it("does not run a request aborted just as its slot is granted", async () => {
    const { gate, started, submit, finish } = setUp({ maxConcurrent: 1, maxQueued: 5 });
    const controller = new AbortController();
    const first = submit("a");
    const second = submit("b", controller.signal);
    const rejection = expect(second).rejects.toMatchObject(ABORTED);
    finish("a");
    // Abort as soon as the queue hands the slot over, before "b" resumes.
    while (gate.queuedCount > 0) await Promise.resolve();
    controller.abort();
    await rejection;
    await first;
    expect(started).toEqual(["a"]);
    expect(gate.activeCount).toBe(0);
  });

  it("times out a waiter with 503 OVERLOADED and frees its queue entry", async () => {
    vi.useFakeTimers();
    const { gate, started, submit, finish } = setUp({
      maxConcurrent: 1,
      maxQueued: 1,
      maxWaitMs: 1_000,
    });
    const first = submit("a");
    const timedOut = expect(submit("b")).rejects.toMatchObject(OVERLOADED);
    await vi.advanceTimersByTimeAsync(1_000);
    await timedOut;
    expect(gate.queuedCount).toBe(0);

    const third = submit("c");
    await vi.advanceTimersByTimeAsync(400);
    finish("a");
    await first;
    await vi.advanceTimersByTimeAsync(0);
    // The wait timer must be gone once a waiter has its slot.
    expect(vi.getTimerCount()).toBe(0);
    finish("c");
    expect(await third).toEqual({ value: "c", queueWaitMs: 400 });
    expect(started).toEqual(["a", "c"]);
  });

  it("releases the slot when fn rejects or throws synchronously", async () => {
    const gate = createConcurrencyGate({ maxConcurrent: 1, maxQueued: 5 });
    const rejected = gate.run(() => Promise.reject(new Error("rejected")));
    const threw = gate.run(() => {
      throw new Error("threw");
    });
    const last = gate.run(async () => "ok");
    await expect(rejected).rejects.toThrow("rejected");
    await expect(threw).rejects.toThrow("threw");
    expect((await last).value).toBe("ok");
    expect(gate).toMatchObject({ activeCount: 0, queuedCount: 0 });
  });
});

describe("gate integration", () => {
  const hotel = { id: "h1", name: "Hotel", timezone: "Asia/Singapore", rooms: 10 };
  const request = (overrides: Partial<HandoverRequest> = {}): HandoverRequest => ({
    hotel,
    morningDate: "2026-05-30",
    proseText: "",
    events: [
      {
        id: "evt_1",
        timestamp: "2026-05-30T01:00:00+08:00",
        type: "note",
        room: null,
        guest: null,
        description: "Lobby light flickers",
        status: "unresolved",
      },
    ],
    ...overrides,
  });
  const post = (body: unknown) =>
    action({
      request: new Request("http://localhost/handover", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    } as Parameters<typeof action>[0]);

  beforeEach(() => {
    for (const method of ["info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(() => {});
    }
  });

  it("fast paths never touch the gate", async () => {
    const run = vi.fn();
    const concurrencyGate = { activeCount: 0, queuedCount: 0, run };
    await generateHandover(request({ events: [] }), { concurrencyGate });
    const [event] = request().events;
    const res = await generateHandover(
      request({ events: [{ ...event, timestamp: "2026-05-30T09:00:00+08:00" }] }),
      { concurrencyGate },
    );
    expect(res.warnings).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
  });

  it("holds one slot across dating and synthesis, and logs the wait and effort", async () => {
    const concurrencyGate = createConcurrencyGate({ maxConcurrent: 1, maxQueued: 5 });
    const { signal } = new AbortController();
    const seen: unknown[] = [];
    const synthesizer: HandoverSynthesizer = {
      effort: "low",
      synthesize: async (input) => {
        seen.push(concurrencyGate.activeCount, input.signal);
        return {
          model: "mock",
          raw: {
            items: [
              {
                text: "Check the lobby light.",
                priority: "act",
                state: "new_tonight",
                refs: ["evt_1"],
                room: null,
                category: null,
                flags: [],
              },
            ],
            warnings: [],
          },
        };
      },
    };
    await generateHandover(request({ proseText: "Undated note about a tap." }), {
      synthesizer,
      concurrencyGate,
      signal,
      proseDateResolver: {
        resolveDates: async (input) => {
          seen.push(concurrencyGate.activeCount, input.signal);
          return { dates: {}, model: "mock" };
        },
      },
    });
    expect(seen).toEqual([1, signal, 1, signal]);
    expect(concurrencyGate.activeCount).toBe(0);

    const logs = vi.mocked(console.info).mock.calls.map(([line]) => JSON.parse(line));
    expect(logs.find((log) => log.event === "handover_generated")).toMatchObject({
      effort: "low",
      queueWaitMs: expect.any(Number),
    });
  });

  it("sends Retry-After only on a retryable 503", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const misconfigured = await post(request());
    expect(misconfigured.status).toBe(503);
    expect(misconfigured.headers.has("Retry-After")).toBe(false);

    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubGlobal("fetch", async () =>
      Response.json({}, { status: 429, headers: { "x-should-retry": "false" } }),
    );
    const limited = await post(request());
    expect(limited.status).toBe(503);
    expect(limited.headers.get("Retry-After")).toBe("5");
  });

  it("maps a cancelled model call to REQUEST_ABORTED", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_url: unknown, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
          controller.abort();
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const input: SynthesizerInput = {
      hotel,
      morningDate: "2026-05-30",
      previousMorningDate: "2026-05-29",
      shiftEndIso: "",
      tonightStartIso: "",
      events: [],
      proseChunks: [],
      excludedFutureEvents: 0,
      excludedFutureProseChunks: 0,
      signal: controller.signal,
    };
    await expect(
      new AnthropicHandoverSynthesizer({ apiKey: "test-key" }).synthesize(input),
    ).rejects.toMatchObject(ABORTED);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reads ANTHROPIC_EFFORT, falling back to low when unset or invalid", () => {
    const effortFor = (value: string) => {
      vi.stubEnv("ANTHROPIC_EFFORT", value);
      return new AnthropicHandoverSynthesizer().effort;
    };
    expect(["medium", " HIGH ", "", "turbo"].map(effortFor)).toEqual([
      "medium",
      "high",
      "low",
      "low",
    ]);
    expect(new AnthropicHandoverSynthesizer({ effort: "medium" }).effort).toBe("medium");
  });
});
