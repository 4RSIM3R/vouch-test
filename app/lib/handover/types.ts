/** Data contracts for `POST /handover`. Keep free of imports: shared by server and browser. */

export interface Hotel {
  id: string;
  name: string;
  /** UTC offset such as "+08:00", or an IANA name such as "Asia/Singapore". */
  timezone: string;
  rooms?: number;
}

export interface FrontDeskEvent {
  id: string;
  /** ISO 8601 with offset. */
  timestamp: string;
  type: string;
  room: string | null;
  guest: string | null;
  description: string;
  status: string;
}

export interface HandoverRequest {
  hotel: Hotel;
  events: FrontDeskEvent[];
  proseText: string;
  /** YYYY-MM-DD. The shift ends at 07:00 on this date in the hotel's timezone. */
  morningDate: string;
}

export type HandoverPriority = "act" | "pending" | "fyi";

export type HandoverState =
  | "still_open"
  | "newly_resolved"
  | "new_tonight"
  | "resolved_earlier";

export interface HandoverItem {
  id?: string;
  text: string;
  priority: HandoverPriority;
  state: HandoverState;
  /** Keys into `HandoverResponse.sources`. */
  refs: string[];
  room?: string | null;
  category?: string;
  /** Contradictions, gaps and ambiguities the manager should know about. */
  flags?: string[];
}

export interface HandoverSource {
  /** Verbatim event description or prose excerpt. Untrusted: render as text, never as HTML. */
  text: string;
  kind?: "event" | "prose";
  timestamp?: string | null;
  room?: string | null;
  guest?: string | null;
  type?: string | null;
  status?: string | null;
  shiftLabel?: string | null;
}

export interface HandoverResponse {
  morningDate: string;
  hotel?: Hotel;
  items: HandoverItem[];
  sources: Record<string, HandoverSource>;
  warnings: string[];
  meta?: {
    /** Events at or before the cutoff, i.e. those the handover was built from. */
    eventCount: number;
    excludedFutureEvents: number;
    /** Prose excerpts at or before the cutoff. */
    proseChunks: number;
    generatedAt: string;
    mode?: "live" | "preview";
  };
}

export interface HandoverErrorResponse {
  error: string;
  details?: string[];
  code?: string;
}
