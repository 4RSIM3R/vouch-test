import { z } from "zod";

import { HandoverServiceError, toErrorResponse } from "~/lib/handover/server/errors";
import { createRequestLogger } from "~/lib/handover/server/logger";
import { generateHandover } from "~/lib/handover/server/service";
import type { HandoverErrorResponse, HandoverRequest } from "~/lib/handover/types";

import type { Route } from "./+types/handover";

const MAX_ERROR_DETAILS = 50;
const UTC_OFFSET = /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/;
const ISO_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Round-trips through Date.UTC, which would otherwise roll 30 Feb over into March. */
function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value);
  return match !== null && isCalendarDate(match[1]) && !Number.isNaN(Date.parse(value));
}

function isTimezone(value: string): boolean {
  if (value === "Z" || UTC_OFFSET.test(value)) return true;
  // Some runtimes let Intl accept loose offsets such as "+08"; only names may reach it.
  if (!/^[A-Za-z]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const nonEmpty = z.string().regex(/\S/, "Must not be empty");

const handoverRequestSchema = z.object({
  hotel: z.object({
    id: nonEmpty,
    name: nonEmpty,
    timezone: z
      .string()
      .refine(isTimezone, 'Must be a UTC offset such as "+08:00", "Z", or an IANA timezone'),
    rooms: z.number().int().positive().optional(),
  }),
  morningDate: z.string().refine(isCalendarDate, "Must be a valid calendar date (YYYY-MM-DD)"),
  events: z.array(
    z.object({
      id: nonEmpty,
      timestamp: z
        .string()
        .refine(isTimestamp, "Must be a valid ISO 8601 timestamp with an explicit offset or Z"),
      type: nonEmpty,
      room: z.string().nullable(),
      guest: z.string().nullable(),
      description: z.string(),
      status: nonEmpty,
    }),
  ),
  proseText: z.string(),
}) satisfies z.ZodType<HandoverRequest>;

function formatIssues(issues: z.core.$ZodIssue[]): string[] {
  const details = issues
    .slice(0, MAX_ERROR_DETAILS)
    .map((issue) => `${issue.path.map(String).join(".") || "body"}: ${issue.message}`);
  if (issues.length > MAX_ERROR_DETAILS) {
    details.push(`...and ${issues.length - MAX_ERROR_DETAILS} more`);
  }
  return details;
}

// ---------------------------------------------------------------------------
// Logging and responses
// ---------------------------------------------------------------------------

/** Unvalidated input: only short strings are worth logging. */
function loggable(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, 100) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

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

  const parsed = handoverRequestSchema.safeParse(body);
  if (!parsed.success) {
    const details = formatIssues(parsed.error.issues);
    const hotel = isRecord(body.hotel) ? body.hotel : {};
    createRequestLogger({
      requestId,
      hotelId: loggable(hotel.id),
      hotelName: loggable(hotel.name),
      morningDate: loggable(body.morningDate),
      timezone: loggable(hotel.timezone),
    }).warn("handover_validation_failed", {
      reason: details[0],
      status: 400,
      code: "VALIDATION_ERROR",
      issueCount: parsed.error.issues.length,
      durationMs: elapsed(),
    });
    return errorResponse(requestId, 400, {
      error: "Invalid handover request",
      code: "VALIDATION_ERROR",
      details,
    });
  }

  try {
    // The service logs successful runs itself.
    const handover = await generateHandover(parsed.data, { requestId });
    return Response.json(handover, { headers: { "X-Request-Id": requestId } });
  } catch (error) {
    const { hotel, morningDate } = parsed.data;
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
    logger.error("handover_failed", {
      reason,
      status: failure.status,
      code: failure.body.code,
      details: failure.body.details,
      retryable: error instanceof HandoverServiceError ? error.retryable : false,
      durationMs: elapsed(),
      error,
    });
    return errorResponse(requestId, failure.status, failure.body);
  }
}
