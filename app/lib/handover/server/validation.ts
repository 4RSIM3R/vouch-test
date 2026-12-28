/** Request schema and payload validation for `POST /handover`. */

import { z } from "zod";

import type { HandoverRequest } from "../types";
import { isValidCalendarDate, isValidTimezone } from "./time-window";

const MAX_ERROR_DETAILS = 50;
const ISO_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value);
  return match !== null && isValidCalendarDate(match[1]) && !Number.isNaN(Date.parse(value));
}

const nonEmpty = z.string().regex(/\S/, "Must not be empty");

export const handoverRequestSchema = z.object({
  hotel: z.object({
    id: nonEmpty,
    name: nonEmpty,
    timezone: z
      .string()
      .refine(
        isValidTimezone,
        'Must be a UTC offset such as "+08:00", "Z", or an IANA timezone',
      ),
    rooms: z.number().int().positive().optional(),
  }),
  morningDate: z
    .string()
    .refine(isValidCalendarDate, "Must be a valid calendar date (YYYY-MM-DD)"),
  events: z.array(
    z.object({
      id: nonEmpty,
      timestamp: z
        .string()
        .refine(
          isValidIsoTimestamp,
          "Must be a valid ISO 8601 timestamp with an explicit offset or Z",
        ),
      type: nonEmpty,
      room: z.string().nullable(),
      guest: z.string().nullable(),
      description: z.string(),
      status: nonEmpty,
    }),
  ),
  proseText: z.string(),
}) satisfies z.ZodType<HandoverRequest>;

export type ValidationResult =
  | { ok: true; data: HandoverRequest }
  | { ok: false; details: string[]; issueCount: number };

export function validateHandoverRequest(body: Record<string, unknown>): ValidationResult {
  const parsed = handoverRequestSchema.safeParse(body);
  if (parsed.success) return { ok: true, data: parsed.data };

  const details = parsed.error.issues
    .slice(0, MAX_ERROR_DETAILS)
    .map((issue) => `${issue.path.map(String).join(".") || "body"}: ${issue.message}`);
  if (parsed.error.issues.length > MAX_ERROR_DETAILS) {
    details.push(`...and ${parsed.error.issues.length - MAX_ERROR_DETAILS} more`);
  }
  return { ok: false, details, issueCount: parsed.error.issues.length };
}
