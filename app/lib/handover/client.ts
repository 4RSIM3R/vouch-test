import { skipToken, useQuery } from "@tanstack/react-query";

import type {
  FrontDeskEvent,
  HandoverErrorResponse,
  HandoverRequest,
  HandoverResponse,
  Hotel,
} from "./types";

export interface SampleFeedResponse {
  hotel: Hotel;
  events: FrontDeskEvent[];
  proseText: string;
  defaultMorningDate: string;
  availableMornings: string[];
}

export class HandoverApiError extends Error {
  /** HTTP status, or 0 when the server could not be reached. */
  readonly status: number;
  readonly code?: string;
  readonly details?: string[];

  constructor(
    message: string,
    options: { status: number; code?: string; details?: string[]; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = "HandoverApiError";
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(url, init);
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined; // e.g. an HTML error page from a proxy; handled below.
    }
  } catch (cause) {
    // Let cancellation through untouched so callers can tell it from a failure.
    if (init?.signal?.aborted) throw cause;
    throw new HandoverApiError("Could not reach the server. Check your connection and try again.", {
      status: 0,
      code: "NETWORK_ERROR",
      cause,
    });
  }

  if (!response.ok) {
    const failure = (body ?? {}) as Partial<HandoverErrorResponse>;
    throw new HandoverApiError(failure.error ?? `Request failed with status ${response.status}`, {
      status: response.status,
      code: failure.code,
      details: failure.details,
    });
  }
  if (typeof body !== "object" || body === null) {
    throw new HandoverApiError("The server returned an unreadable response.", {
      status: response.status,
      code: "INVALID_RESPONSE",
    });
  }
  return body as T;
}

export function fetchSampleFeed(): Promise<SampleFeedResponse> {
  return requestJson<SampleFeedResponse>("/api/sample");
}

export function postHandover(
  payload: HandoverRequest,
  signal?: AbortSignal,
): Promise<HandoverResponse> {
  return requestJson<HandoverResponse>("/handover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
}

export function useSampleFeed() {
  return useQuery<SampleFeedResponse, Error>({
    queryKey: ["sample-feed"],
    queryFn: fetchSampleFeed,
    staleTime: Infinity,
  });
}

/**
 * Generates the handover for `request`, or idles while it is null. While idle `isPending` is
 * true but `isFetching` is false; `isLoading` is true only during a first fetch.
 */
export function useHandoverQuery(request: HandoverRequest | null) {
  return useQuery<HandoverResponse, Error>({
    // TanStack serializes the key with sorted object keys, so equal payloads share a cache entry.
    queryKey: ["handover", request],
    queryFn: request ? ({ signal }) => postHandover(request, signal) : skipToken,
    staleTime: Infinity,
    // Generation is expensive: only a changed payload or an explicit refetch() should trigger it.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
