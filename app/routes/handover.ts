import { HandoverServiceError, toErrorResponse } from "~/lib/handover/server/errors";
import { createRequestLogger } from "~/lib/handover/server/logger";
import { generateHandover } from "~/lib/handover/server/service";
import { isRecord, validateHandoverRequest } from "~/lib/handover/server/validation";
import type { HandoverErrorResponse } from "~/lib/handover/types";

import type { Route } from "./+types/handover";

/** Sent when the service is overloaded or the model is rate limited. */
const RETRY_AFTER_SECONDS = "5";

/** Unvalidated input: only short strings are worth logging. */
function loggable(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, 100) : undefined;
}

function errorResponse(
  requestId: string,
  status: number,
  body: HandoverErrorResponse,
  headers?: Record<string, string>,
) {
  return Response.json(body, { status, headers: { ...headers, "X-Request-Id": requestId } });
}

function methodNotAllowed() {
  return errorResponse(
    crypto.randomUUID(),
    405,
    {
      error: "Method not allowed. Use POST /handover with a JSON body.",
      code: "METHOD_NOT_ALLOWED",
    },
    { Allow: "POST" },
  );
}

function rejectBody(requestId: string, reason: string, detail: string, durationMs: number) {
  createRequestLogger({ requestId }).warn("handover_validation_failed", {
    reason,
    status: 400,
    code: "INVALID_JSON",
    issueCount: 1,
    durationMs,
  });
  return errorResponse(requestId, 400, {
    error: "Invalid handover request",
    code: "INVALID_JSON",
    details: [detail],
  });
}

export function loader() {
  return methodNotAllowed();
}

export async function action({ request }: Route.ActionArgs) {
  // React Router sends PUT, PATCH and DELETE here too.
  if (request.method !== "POST") return methodNotAllowed();

  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return rejectBody(requestId, "malformed_json", "body: Must be valid JSON", elapsed());
  }
  if (!isRecord(body)) {
    return rejectBody(requestId, "body_not_object", "body: Must be a JSON object", elapsed());
  }

  const validation = validateHandoverRequest(body);
  if (!validation.ok) {
    const hotel = isRecord(body.hotel) ? body.hotel : {};
    createRequestLogger({
      requestId,
      hotelId: loggable(hotel.id),
      hotelName: loggable(hotel.name),
      morningDate: loggable(body.morningDate),
      timezone: loggable(hotel.timezone),
    }).warn("handover_validation_failed", {
      reason: validation.details[0],
      status: 400,
      code: "VALIDATION_ERROR",
      issueCount: validation.issueCount,
      durationMs: elapsed(),
    });
    return errorResponse(requestId, 400, {
      error: "Invalid handover request",
      code: "VALIDATION_ERROR",
      details: validation.details,
    });
  }

  try {
    // The service logs successful runs itself.
    const handover = await generateHandover(validation.data, {
      requestId,
      signal: request.signal,
    });
    return Response.json(handover, { headers: { "X-Request-Id": requestId } });
  } catch (error) {
    const { hotel, morningDate } = validation.data;
    const logger = createRequestLogger({
      requestId,
      hotelId: hotel.id,
      hotelName: hotel.name,
      morningDate,
      timezone: hotel.timezone,
    });
    const reason = error instanceof Error ? error.message : String(error);

    // Thrown by the time-window code for dates and offsets that the schema let through.
    if (error instanceof RangeError) {
      logger.warn("handover_validation_failed", {
        reason,
        status: 400,
        code: "VALIDATION_ERROR",
        issueCount: 1,
        durationMs: elapsed(),
      });
      return errorResponse(requestId, 400, {
        error: "Invalid handover request",
        code: "VALIDATION_ERROR",
        details: [reason],
      });
    }

    const failure = toErrorResponse(error);
    const retryable = error instanceof HandoverServiceError && error.retryable;
    if (failure.status === 499) {
      logger.warn("handover_aborted", {
        reason,
        status: failure.status,
        code: failure.body.code,
        durationMs: elapsed(),
      });
    } else {
      logger.error("handover_failed", {
        reason,
        status: failure.status,
        code: failure.body.code,
        details: failure.body.details,
        retryable,
        durationMs: elapsed(),
        error,
      });
    }
    return errorResponse(
      requestId,
      failure.status,
      failure.body,
      failure.status === 503 && retryable ? { "Retry-After": RETRY_AFTER_SECONDS } : undefined,
    );
  }
}
