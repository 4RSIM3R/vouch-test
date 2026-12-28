import { z } from "zod";

import { buildPreviewHandover } from "~/lib/handover/preview-fixtures";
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

type LogLevel = "info" | "warn" | "error";

function log(level: LogLevel, event: string, fields: Record<string, unknown>): void {
  console[level](JSON.stringify({ level, event, ...fields }));
}

/** Unvalidated input: only short strings are worth logging. */
function loggable(value: unknown): string | null {
  return typeof value === "string" ? value.slice(0, 100) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(status: number, body: HandoverErrorResponse, headers?: HeadersInit) {
  return Response.json(body, { status, headers });
}

function methodNotAllowed() {
  return errorResponse(
    405,
    {
      error: "Method not allowed. Use POST /handover with a JSON body.",
      code: "METHOD_NOT_ALLOWED",
    },
    { Allow: "POST" },
  );
}

function rejectBody(reason: string, detail: string) {
  log("warn", "handover_validation_failed", {
    hotelId: null,
    morningDate: null,
    reason,
    issueCount: 1,
  });
  return errorResponse(400, {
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

  const startedAt = performance.now();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return rejectBody("malformed_json", "body: Must be valid JSON");
  }
  if (!isRecord(body)) {
    return rejectBody("body_not_object", "body: Must be a JSON object");
  }

  const parsed = handoverRequestSchema.safeParse(body);
  if (!parsed.success) {
    const details = formatIssues(parsed.error.issues);
    log("warn", "handover_validation_failed", {
      hotelId: isRecord(body.hotel) ? loggable(body.hotel.id) : null,
      morningDate: loggable(body.morningDate),
      reason: details[0],
      issueCount: parsed.error.issues.length,
    });
    return errorResponse(400, {
      error: "Invalid handover request",
      code: "VALIDATION_ERROR",
      details,
    });
  }

  const input = parsed.data;
  const context = { hotelId: input.hotel.id, morningDate: input.morningDate };

  try {
    // TEMPORARY: UI-first preview engine, to be replaced by the reconciliation/LLM service.
    const handover = buildPreviewHandover(input);
    const isEmptyInput = input.events.length === 0 && input.proseText.trim() === "";
    log("info", "handover_generated", {
      ...context,
      mode: handover.meta?.mode ?? "preview",
      eventCount: handover.meta?.eventCount ?? 0,
      excludedFutureEvents: handover.meta?.excludedFutureEvents ?? 0,
      itemCount: handover.items.length,
      warningCount: handover.warnings.length,
      durationMs: Math.round(performance.now() - startedAt),
      reason: isEmptyInput ? "empty_input" : "preview_engine",
    });
    return Response.json(handover);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const durationMs = Math.round(performance.now() - startedAt);
    if (error instanceof RangeError) {
      log("warn", "handover_validation_failed", { ...context, reason, issueCount: 1, durationMs });
      return errorResponse(400, {
        error: "Invalid handover request",
        code: "VALIDATION_ERROR",
        details: [reason],
      });
    }
    log("error", "handover_failed", { ...context, reason, durationMs });
    return errorResponse(500, { error: "Handover generation failed", code: "GENERATION_FAILED" });
  }
}
