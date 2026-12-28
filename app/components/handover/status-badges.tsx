import { FileText, ListChecks, TriangleAlert } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import type {
  HandoverPriority,
  HandoverSource,
  HandoverState,
} from "~/lib/handover/types";

const PRIORITY: Record<HandoverPriority, { label: string; className: string }> = {
  act: {
    label: "Act First",
    className: "bg-destructive text-destructive-foreground",
  },
  pending: {
    label: "Pending",
    className: "bg-warning text-warning-foreground",
  },
  fyi: {
    label: "FYI",
    className: "border-info/40 bg-info-surface text-info",
  },
};

const STATE: Record<HandoverState, { label: string; className: string }> = {
  still_open: {
    label: "Still open",
    className: "border-warning/50 bg-warning-surface text-warning",
  },
  new_tonight: {
    label: "New tonight",
    className: "border-info/50 bg-info-surface text-info",
  },
  newly_resolved: {
    label: "Newly resolved",
    className: "border-success/50 bg-success-surface text-success",
  },
  resolved_earlier: {
    label: "Resolved earlier",
    className: "border-border bg-muted text-muted-foreground",
  },
};

export function PriorityBadge({ priority }: { priority: HandoverPriority }) {
  const { label, className } = PRIORITY[priority];
  return <Badge className={cn("font-semibold", className)}>{label}</Badge>;
}

export function StateBadge({ state }: { state: HandoverState }) {
  const { label, className } = STATE[state];
  return (
    <Badge variant="outline" className={className}>
      {label}
    </Badge>
  );
}

/** Falls back to the ID prefix when the source is missing or carries no kind. */
function sourceKind(refId: string, source?: HandoverSource) {
  return source?.kind ?? (refId.startsWith("evt") ? "event" : "prose");
}

export function SourceKindBadge({
  refId,
  source,
}: {
  refId: string;
  source?: HandoverSource;
}) {
  const isEvent = sourceKind(refId, source) === "event";
  const Icon = isEvent ? ListChecks : FileText;
  return (
    <Badge variant="secondary">
      <Icon aria-hidden="true" />
      {isEvent ? "Structured event" : "Prose night log"}
    </Badge>
  );
}

export function SourceRefButton({
  refId,
  source,
  onClick,
}: {
  refId: string;
  source?: HandoverSource;
  onClick: () => void;
}) {
  const isEvent = sourceKind(refId, source) === "event";
  const Icon = isEvent ? ListChecks : FileText;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Inspect ${isEvent ? "event" : "night log"} source ${refId}`}
      className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border bg-muted px-2 py-0.5 font-mono text-xs text-foreground transition-colors outline-none hover:border-primary hover:text-primary focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{refId}</span>
    </button>
  );
}

/** Flag text can quote untrusted input, so it is only ever rendered as text. */
export function FlagList({ flags }: { flags?: string[] }) {
  if (!flags?.length) return null;
  return (
    <ul aria-label="Flags" className="space-y-1.5">
      {flags.map((flag, index) => (
        <li
          key={index}
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-2.5 py-1.5 text-sm font-medium text-warning"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{flag}</span>
        </li>
      ))}
    </ul>
  );
}
