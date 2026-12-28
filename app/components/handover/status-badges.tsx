import { FileText, ListChecks, TriangleAlert } from "lucide-react";

import { cn } from "~/lib/utils";
import type {
  HandoverPriority,
  HandoverSource,
  HandoverState,
} from "~/lib/handover/types";

const PRIORITY: Record<
  HandoverPriority,
  { label: string; className: string; dot: string }
> = {
  act: {
    label: "Act First",
    className:
      "bg-red-50 text-red-700 ring-red-600/15 dark:bg-red-500/10 dark:text-red-300",
    dot: "bg-red-600",
  },
  pending: {
    label: "Pending",
    className:
      "bg-amber-50 text-amber-800 ring-amber-600/20 dark:bg-amber-500/10 dark:text-amber-300",
    dot: "bg-amber-500",
  },
  fyi: {
    label: "FYI",
    className:
      "bg-zinc-50 text-zinc-600 ring-zinc-500/15 dark:bg-zinc-500/10 dark:text-zinc-300",
    dot: "bg-zinc-400",
  },
};

const STATE: Record<
  HandoverState,
  { label: string; className: string; dot: string }
> = {
  still_open: {
    label: "Still open",
    className: "text-foreground",
    dot: "bg-amber-500",
  },
  new_tonight: {
    label: "New tonight",
    className: "text-foreground",
    dot: "bg-sky-600",
  },
  newly_resolved: {
    label: "Newly resolved",
    className: "text-muted-foreground",
    dot: "bg-emerald-600",
  },
  resolved_earlier: {
    label: "Resolved earlier",
    className: "text-muted-foreground",
    dot: "bg-zinc-300 dark:bg-zinc-600",
  },
};

function Dot({ className }: { className: string }) {
  return (
    <span
      className={cn("size-1.5 shrink-0 rounded-full", className)}
      aria-hidden="true"
    />
  );
}

export function PriorityBadge({ priority }: { priority: HandoverPriority }) {
  const { label, className, dot } = PRIORITY[priority];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset",
        className,
      )}
    >
      <Dot className={dot} />
      {label}
    </span>
  );
}

export function StateBadge({ state }: { state: HandoverState }) {
  const { label, className, dot } = STATE[state];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap",
        className,
      )}
    >
      <Dot className={dot} />
      {label}
    </span>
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
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {isEvent ? "Structured event" : "Prose night log"}
    </span>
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
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Inspect ${isEvent ? "event" : "night log"} source ${refId}`}
      title={source ? undefined : "Source text was not returned"}
      className={cn(
        "inline-flex min-h-6 max-w-full cursor-pointer items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors outline-none hover:border-foreground/30 hover:bg-muted hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        !source && "border-dashed",
      )}
    >
      <span className="truncate">{refId}</span>
    </button>
  );
}

/** Flag text can quote untrusted input, so it is only ever rendered as text. */
export function FlagList({ flags }: { flags?: string[] }) {
  if (!flags?.length) return null;
  return (
    <ul aria-label="Flags" className="mt-2.5 space-y-1">
      {flags.map((flag, index) => (
        <li
          key={index}
          className="flex items-start gap-2 text-xs leading-relaxed text-amber-950/85 dark:text-amber-200/90"
        >
          <TriangleAlert
            className="mt-0.5 size-3.5 shrink-0 text-amber-600"
            aria-hidden="true"
          />
          <span className="min-w-0 break-words">{flag}</span>
        </li>
      ))}
    </ul>
  );
}
