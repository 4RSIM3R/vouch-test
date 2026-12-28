import { PlayIcon, RotateCcwIcon } from "lucide-react";
import { useId, useMemo, useRef, useState, type FormEvent } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { Textarea } from "~/components/ui/textarea";
import type { FrontDeskEvent, HandoverRequest, Hotel } from "~/lib/handover/types";

export interface PayloadSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  request: HandoverRequest;
  sampleRequest: HandoverRequest | null;
  onApply: (next: HandoverRequest) => void;
  isSubmitting?: boolean;
}

/** The request as edited: events stay raw text so half-typed JSON is never lost. */
interface Draft {
  hotel: Hotel;
  morningDate: string;
  eventsText: string;
  proseText: string;
}

const INVALID_DATE = "2026-02-30";
const VALID_DATE = "2026-05-30";

const XSS_PAYLOAD =
  '<script>alert("xss")</script><img src=x onerror=alert(1)><b>Raw HTML</b>';

/** Date and offset are fixed so both entries always fall inside the shift. */
const XSS_REQUEST = {
  timezone: "+08:00",
  morningDate: VALID_DATE,
  events: [
    {
      id: "evt_xss_1",
      timestamp: `${VALID_DATE}T02:15:00+08:00`,
      type: "complaint",
      room: "101",
      guest: "Test Guest",
      description: XSS_PAYLOAD,
      status: "unresolved",
    },
  ] satisfies FrontDeskEvent[],
  proseText: `## Night of Fri 29 May 2026 → morning Sat 30 May 2026\n\n- Room 102 note: ${XSS_PAYLOAD}\n`,
};

function formatEvents(events: unknown): string {
  return JSON.stringify(events, null, 2);
}

function toDraft(request: HandoverRequest): Draft {
  return {
    hotel: request.hotel,
    morningDate: request.morningDate,
    eventsText: formatEvents(request.events),
    proseText: request.proseText,
  };
}

type ParsedEvents =
  | { events: FrontDeskEvent[]; error: null }
  | { events: null; error: string };

/** Checks syntax only. Event fields are left to the endpoint so its 4xx path stays testable. */
function parseEvents(text: string): ParsedEvents {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value)
      ? { events: value as FrontDeskEvent[], error: null }
      : { events: null, error: "Events must be a JSON array, for example []." };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "could not be parsed";
    return { events: null, error: `Invalid JSON: ${reason}` };
  }
}

export function PayloadSheet({ open, onOpenChange, ...formProps }: PayloadSheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 sm:max-w-2xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>Test a custom payload</SheetTitle>
          <SheetDescription>
            Load a scenario or edit the request, then send it to the real POST /handover
            endpoint.
          </SheetDescription>
        </SheetHeader>
        {/* Unmounts with the sheet, so each opening starts from the current request. */}
        <PayloadForm {...formProps} onClose={() => onOpenChange(false)} />
      </SheetContent>
    </Sheet>
  );
}

function PayloadForm({
  request,
  sampleRequest,
  onApply,
  isSubmitting = false,
  onClose,
}: Omit<PayloadSheetProps, "open" | "onOpenChange"> & { onClose: () => void }) {
  const id = useId();
  const eventsRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(() => toDraft(request));
  const parsed = useMemo(() => parseEvents(draft.eventsText), [draft.eventsText]);

  const patch = (next: Partial<Draft>) => setDraft((current) => ({ ...current, ...next }));
  const patchHotel = (next: Partial<Hotel>) =>
    setDraft((current) => ({ ...current, hotel: { ...current.hotel, ...next } }));

  const loadEmptyFeed = () =>
    setDraft((current) => ({
      ...current,
      eventsText: "[]",
      proseText: "",
      // Otherwise the invalid-date scenario would carry over and mask the empty-feed warnings.
      morningDate: current.morningDate === INVALID_DATE ? VALID_DATE : current.morningDate,
    }));

  const loadXssTest = () =>
    setDraft((current) => ({
      hotel: { ...current.hotel, timezone: XSS_REQUEST.timezone },
      morningDate: XSS_REQUEST.morningDate,
      eventsText: formatEvents(XSS_REQUEST.events),
      proseText: XSS_REQUEST.proseText,
    }));

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;
    if (parsed.error !== null) {
      eventsRef.current?.focus();
      return;
    }
    onApply({
      hotel: draft.hotel,
      events: parsed.events,
      proseText: draft.proseText,
      morningDate: draft.morningDate,
    });
    onClose();
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Scenarios</legend>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!sampleRequest}
              onClick={() => sampleRequest && setDraft(toDraft(sampleRequest))}
            >
              Sample Feed (Lumen Boutique)
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={loadEmptyFeed}>
              Empty Feed
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={loadXssTest}>
              HTML / XSS Safety Test
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => patch({ morningDate: INVALID_DATE })}
            >
              Invalid Date (4xx Test)
            </Button>
          </div>
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${id}-hotel-id`}>Hotel ID</Label>
            <Input
              id={`${id}-hotel-id`}
              value={draft.hotel.id}
              onChange={(event) => patchHotel({ id: event.target.value })}
              className="font-mono"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-hotel-name`}>Hotel Name</Label>
            <Input
              id={`${id}-hotel-name`}
              value={draft.hotel.name}
              onChange={(event) => patchHotel({ name: event.target.value })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-timezone`}>Timezone</Label>
            <Input
              id={`${id}-timezone`}
              value={draft.hotel.timezone}
              onChange={(event) => patchHotel({ timezone: event.target.value })}
              placeholder="+08:00 or Asia/Singapore"
              className="font-mono"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-morning-date`}>Morning Date</Label>
            {/* Not type="date": that input cannot hold an impossible date such as 2026-02-30. */}
            <Input
              id={`${id}-morning-date`}
              value={draft.morningDate}
              onChange={(event) => patch({ morningDate: event.target.value })}
              placeholder="YYYY-MM-DD"
              className="font-mono"
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${id}-events`}>
              <span>
                <code className="font-mono">events</code> JSON
              </span>
            </Label>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={parsed.error !== null}
              onClick={() =>
                parsed.events && patch({ eventsText: formatEvents(parsed.events) })
              }
            >
              Format JSON
            </Button>
          </div>
          <Textarea
            ref={eventsRef}
            id={`${id}-events`}
            value={draft.eventsText}
            onChange={(event) => patch({ eventsText: event.target.value })}
            spellCheck={false}
            aria-invalid={parsed.error !== null}
            aria-describedby={`${id}-events-status`}
            className="field-sizing-fixed h-72 resize-y font-mono text-xs md:text-xs"
          />
          <p
            id={`${id}-events-status`}
            aria-live="polite"
            className={
              parsed.error !== null
                ? "text-sm break-words text-destructive"
                : "text-sm text-muted-foreground"
            }
          >
            {parsed.error ??
              `${parsed.events?.length} ${parsed.events?.length === 1 ? "event" : "events"}`}
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor={`${id}-prose`}>
            <code className="font-mono">proseText</code>
          </Label>
          <Textarea
            id={`${id}-prose`}
            value={draft.proseText}
            onChange={(event) => patch({ proseText: event.target.value })}
            spellCheck={false}
            className="field-sizing-fixed h-56 resize-y font-mono text-xs md:text-xs"
          />
        </div>
      </div>

      <SheetFooter className="flex-row flex-wrap justify-end border-t">
        <Button type="button" variant="outline" onClick={() => setDraft(toDraft(request))}>
          <RotateCcwIcon aria-hidden />
          Reset to current
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          <PlayIcon aria-hidden />
          {isSubmitting ? "Running…" : "Run POST /handover"}
        </Button>
      </SheetFooter>
    </form>
  );
}
