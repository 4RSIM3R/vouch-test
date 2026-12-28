/**
 * Structured logging: one JSON object per line, so a bad handover can be traced by
 * hotel (`hotelId`), night (`morningDate`) and cause (`reason`).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface HandoverLogRecord {
  timestamp: string;
  level: LogLevel;
  event: string;
  requestId?: string;
  hotelId?: string;
  hotelName?: string;
  morningDate?: string;
  timezone?: string;
  reason?: string;
  durationMs?: number;
  [key: string]: unknown;
}

type LogFields = Omit<HandoverLogRecord, "timestamp" | "level" | "event">;

const MAX_STRING = 1_000;
const MAX_ENTRIES = 50;
const MAX_DEPTH = 4;
const MAX_LINE = 16_000;
const REDACTED = "[redacted]";

/** Always kept when an oversized line is cut down. */
const CONTEXT_KEYS = [
  "requestId",
  "hotelId",
  "hotelName",
  "morningDate",
  "timezone",
  "reason",
  "durationMs",
];

const SECRET_NAME =
  /api[-_]?key|secret|token|passw(?:or)?d|authorization|cookie|credential|private[-_]?key/i;

const SECRET_VALUE =
  /\bBearer\s+[\w.~+/=-]+|\b(?:sk|pk|rk)[-_][\w-]{12,}|\bAIza[\w-]{20,}|\bgsk_\w{12,}|\bgh[pousr]_\w{20,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;

function redact(text: string): string {
  let safe = text.replace(SECRET_VALUE, REDACTED);
  // Catches provider keys of any format, e.g. when an SDK error echoes the key back.
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 12 && SECRET_NAME.test(name)) {
      safe = safe.replaceAll(value, REDACTED);
    }
  }
  return safe;
}

function sanitizeString(text: string): string {
  // Bound the redaction work first; the margin keeps a secret from straddling the final cut.
  const safe = redact(text.slice(0, MAX_STRING * 4));
  if (safe.length <= MAX_STRING && text.length <= MAX_STRING * 4) return safe;
  return `${safe.slice(0, MAX_STRING)}…[truncated, ${text.length} chars]`;
}

function sanitize(value: unknown, depth: number): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return `[${typeof value}]`;
  if (value === null || typeof value !== "object") return value;
  // Also what terminates circular references.
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? "[array]" : "[object]";

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
      stack: value.stack && sanitizeString(value.stack),
      cause: value.cause === undefined ? undefined : sanitize(value.cause, depth + 1),
    };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ENTRIES).map((item) => sanitize(item, depth + 1));
    if (value.length > MAX_ENTRIES) items.push(`…[${value.length - MAX_ENTRIES} more]`);
    return items;
  }

  const result: Record<string, unknown> = {};
  const keys = Object.keys(value);
  for (const key of keys.slice(0, MAX_ENTRIES)) {
    const entry = (value as Record<string, unknown>)[key];
    // Numbers and booleans are kept so usage metrics such as `inputTokens` survive.
    const isSecret =
      SECRET_NAME.test(key) &&
      entry != null &&
      typeof entry !== "number" &&
      typeof entry !== "boolean";
    result[key] = isSecret ? REDACTED : sanitize(entry, depth + 1);
  }
  if (keys.length > MAX_ENTRIES) result._omittedKeys = keys.length - MAX_ENTRIES;
  return result;
}

function serialize(level: LogLevel, event: string, fields: LogFields): string {
  const head = { timestamp: new Date().toISOString(), level, event: sanitizeString(event) };
  try {
    const safe = sanitize(fields, 0) as Record<string, unknown>;
    // `head` is spread twice: first for key order, last so fields cannot overwrite it.
    const line = JSON.stringify({ ...head, ...safe, ...head });
    if (line.length <= MAX_LINE) return line;

    const context = Object.fromEntries(CONTEXT_KEYS.map((key) => [key, safe[key]]));
    return JSON.stringify({
      ...head,
      ...context,
      logTruncated: true,
      originalLength: line.length,
      omittedFields: Object.keys(safe).filter((key) => !CONTEXT_KEYS.includes(key)),
    });
  } catch {
    return JSON.stringify({ ...head, logError: "fields could not be serialized" });
  }
}

/** Writes one JSON line. Never throws: logging must not be able to fail a handover. */
export function logHandoverEvent(level: LogLevel, event: string, fields: LogFields): void {
  try {
    const line = serialize(level, event, fields);
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.info(line);
  } catch {
    // Nothing useful can be done if the console itself fails.
  }
}

/** Logger that attaches the request, hotel and night to every line. */
export function createRequestLogger(base: {
  requestId: string;
  hotelId?: string;
  hotelName?: string;
  morningDate?: string;
  timezone?: string;
}) {
  // Unset context is dropped so it cannot blank out a value passed on an individual line.
  const context = Object.fromEntries(
    Object.entries(base).filter(([, value]) => value !== undefined),
  );
  const at =
    (level: LogLevel) =>
    (event: string, fields: LogFields = {}): void => {
      let merged: LogFields;
      try {
        merged = { ...context, ...fields, ...context };
      } catch {
        // A throwing getter in `fields` must not cost us the hotel and night.
        merged = { ...context, logError: "fields could not be read" };
      }
      logHandoverEvent(level, event, merged);
    };

  return { info: at("info"), warn: at("warn"), error: at("error") };
}
