/**
 * In-process FIFO gate that caps how many handovers use the model at once. Excess requests wait
 * briefly, then fail with a retryable 503. Limits apply per process, not across replicas.
 */

import { GenerationError, requestAborted } from "./errors";

export interface ConcurrencyGateOptions {
  maxConcurrent: number;
  /** Requests allowed to wait; any beyond this are rejected at once. */
  maxQueued: number;
  /** Longest time a request may wait for a slot. Unlimited when omitted. */
  maxWaitMs?: number;
}

export interface ConcurrencyGate {
  readonly activeCount: number;
  readonly queuedCount: number;
  /**
   * Runs `fn` once a slot is free and holds the slot until it settles. Aborting `signal` removes
   * a waiting request; once `fn` has started, stopping it is up to `fn`.
   */
  run<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; queueWaitMs: number }>;
}

/** Longer delays overflow `setTimeout`, which would then fire immediately. */
const MAX_TIMER_MS = 2_147_483_647;

function overloaded(): GenerationError {
  return new GenerationError(
    "Server is busy handling concurrent handover requests. Try again shortly.",
    { status: 503, code: "OVERLOADED", retryable: true },
  );
}

export function createConcurrencyGate(options: ConcurrencyGateOptions): ConcurrencyGate {
  const { maxConcurrent, maxQueued, maxWaitMs } = options;
  if (!(maxConcurrent >= 1)) throw new RangeError("maxConcurrent must be at least 1");

  let active = 0;
  /** Each entry hands its waiter a slot. */
  const queue: (() => void)[] = [];

  function waitForSlot(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanUp = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const grant = () => {
        cleanUp();
        resolve();
      };
      const leave = (error: Error) => {
        cleanUp();
        queue.splice(queue.indexOf(grant), 1);
        reject(error);
      };
      const onAbort = () => leave(requestAborted());

      queue.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (maxWaitMs !== undefined) {
        timer = setTimeout(() => leave(overloaded()), Math.min(maxWaitMs, MAX_TIMER_MS));
      }
    });
  }

  /** Passes the slot straight to the next waiter, so a new arrival can never overtake the queue. */
  function release(): void {
    const next = queue.shift();
    if (next) next();
    else active--;
  }

  return {
    get activeCount() {
      return active;
    },
    get queuedCount() {
      return queue.length;
    },
    async run(fn, signal) {
      if (signal?.aborted) throw requestAborted();

      let queueWaitMs = 0;
      if (active < maxConcurrent) {
        active++;
      } else {
        if (queue.length >= maxQueued) throw overloaded();
        const queuedAt = Date.now();
        await waitForSlot(signal);
        queueWaitMs = Date.now() - queuedAt;
      }

      try {
        // The client may have left between being granted the slot and getting here.
        if (signal?.aborted) throw requestAborted();
        return { value: await fn(), queueWaitMs };
      } finally {
        release();
      }
    },
  };
}

function readIntegerEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= min ? value : fallback;
}

let defaultGate: ConcurrencyGate | undefined;

/** The gate shared by all requests in this process. The environment is read on first use. */
export function getDefaultLlmGate(): ConcurrencyGate {
  defaultGate ??= createConcurrencyGate({
    maxConcurrent: readIntegerEnv("MAX_CONCURRENT_LLM_CALLS", 5, 1),
    maxQueued: readIntegerEnv("MAX_QUEUED_LLM_CALLS", 20, 0),
    maxWaitMs: readIntegerEnv("LLM_QUEUE_TIMEOUT_MS", 60_000, 1),
  });
  return defaultGate;
}
