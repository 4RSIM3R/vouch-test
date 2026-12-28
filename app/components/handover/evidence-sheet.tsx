import { ShieldCheck } from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { cn } from "~/lib/utils";
import type { HandoverItem, HandoverSource } from "~/lib/handover/types";
import {
  FlagList,
  PriorityBadge,
  SourceKindBadge,
  StateBadge,
} from "./status-badges";

export function EvidenceSheet({
  open,
  onOpenChange,
  item,
  activeRefId,
  sources,
  onSelectRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: HandoverItem | null;
  activeRefId: string | null;
  sources: Record<string, HandoverSource>;
  onSelectRef: (refId: string) => void;
}) {
  const refs = item ? [...new Set(item.refs)] : [];

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 sm:max-w-xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>Source evidence</SheetTitle>
          <SheetDescription>
            The original log entries behind this handover item.
          </SheetDescription>
        </SheetHeader>

        {item ? (
          <>
            <div className="max-h-[40dvh] shrink-0 overflow-y-auto border-b bg-card p-4">
              <div className="flex flex-wrap items-center gap-3">
                <PriorityBadge priority={item.priority} />
                <StateBadge state={item.state} />
              </div>
              <p className="mt-2.5 text-sm leading-relaxed break-words whitespace-pre-line">
                {item.text}
              </p>
              <FlagList flags={item.flags} />
            </div>

            {refs.length > 1 && (
              <nav
                aria-label="Jump to source"
                className="flex max-h-28 shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b px-4 py-3"
              >
                {refs.map((refId) => (
                  <Button
                    key={refId}
                    type="button"
                    size="xs"
                    variant="outline"
                    aria-current={refId === activeRefId ? "true" : undefined}
                    className={cn(
                      "font-mono text-[11px] font-normal text-muted-foreground shadow-none",
                      refId === activeRefId &&
                        "border-foreground/30 bg-muted text-foreground",
                    )}
                    onClick={() => onSelectRef(refId)}
                  >
                    {refId}
                  </Button>
                ))}
              </nav>
            )}

            <SourceList
              refs={refs}
              activeRefId={activeRefId}
              sources={sources}
            />
          </>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">
            No handover item selected.
          </p>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** Mounted with the sheet content, so its effect runs once the cards exist. */
function SourceList({
  refs,
  activeRefId,
  sources,
}: {
  refs: string[];
  activeRefId: string | null;
  sources: Record<string, HandoverSource>;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLElement>(null);

  // Not scrollIntoView: it can also scroll the page while the sheet slides in.
  useEffect(() => {
    if (listRef.current && activeRef.current) {
      listRef.current.scrollTop = activeRef.current.offsetTop - 16;
    }
  }, [activeRefId]);

  return (
    <div
      ref={listRef}
      tabIndex={0}
      role="region"
      aria-label="Sources"
      className="relative min-h-0 flex-1 space-y-4 overflow-y-auto p-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
    >
      {refs.length === 0 && (
        <p className="text-sm font-medium text-warning">
          This item cites no sources. Verify it before acting.
        </p>
      )}
      {refs.map((refId) => (
        <SourceCard
          key={refId}
          ref={refId === activeRefId ? activeRef : undefined}
          refId={refId}
          source={Object.hasOwn(sources, refId) ? sources[refId] : undefined}
          active={refId === activeRefId}
        />
      ))}
    </div>
  );
}

function SourceCard({
  ref,
  refId,
  source,
  active,
}: {
  ref?: React.Ref<HTMLElement>;
  refId: string;
  source?: HandoverSource;
  active: boolean;
}) {
  const metadata = source
    ? [
        { label: "Time", value: formatTimestamp(source.timestamp) },
        { label: "Shift", value: source.shiftLabel },
        { label: "Room", value: source.room },
        { label: "Guest", value: source.guest },
        { label: "Type", value: source.type },
        { label: "Status", value: source.status },
      ].filter(({ value }) => value)
    : [];

  return (
    <article
      ref={ref}
      aria-current={active ? "true" : undefined}
      className={cn(
        "space-y-3 rounded-lg border p-4",
        active ? "border-foreground/30 bg-muted/20" : "bg-card",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="min-w-0 font-mono text-[13px] tracking-normal break-all">
            {refId}
          </h3>
          {active && (
            <span className="text-[11px] text-muted-foreground">Selected</span>
          )}
        </div>
        {source && <SourceKindBadge refId={refId} source={source} />}
      </div>

      {source ? (
        <>
          {metadata.length > 0 && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-xs">
              {metadata.map(({ label, value }) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 break-words tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {/* SECURITY: untrusted input. Keep as a JSX text child; never parse as HTML or Markdown. */}
          <pre className="rounded-md border border-border bg-muted/40 p-3.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
            <code>{source.text}</code>
          </pre>
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
            Verbatim source — rendered as untrusted plain text
          </p>
        </>
      ) : (
        <p className="rounded-md bg-warning-surface p-3.5 text-xs leading-relaxed text-warning">
          This source was cited but is missing from the response. Check the
          original log before relying on this item.
        </p>
      )}
    </article>
  );
}

/** Shows the hotel-local time as logged, without converting to the browser's timezone. */
function formatTimestamp(timestamp?: string | null) {
  const match = timestamp?.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/,
  );
  if (!match) return timestamp;
  const [, date, time, offset] = match;
  if (!offset) return `${date} ${time}`;
  return `${date} ${time} (${offset === "Z" ? "UTC" : `UTC${offset}`})`;
}
