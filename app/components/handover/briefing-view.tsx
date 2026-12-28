import { ChevronDown, Inbox } from "lucide-react";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";
import type {
  HandoverItem,
  HandoverPriority,
  HandoverResponse,
  HandoverSource,
  HandoverState,
} from "~/lib/handover/types";
import { FlagList, SourceRefButton, StateBadge } from "./status-badges";

const SECTIONS: {
  priority: HandoverPriority;
  title: string;
  empty: string;
}[] = [
  {
    priority: "act",
    title: "Act First",
    empty: "No items were classed as urgent.",
  },
  {
    priority: "pending",
    title: "Pending Follow-up",
    empty: "No items were classed as pending.",
  },
  {
    priority: "fyi",
    title: "FYI & Resolved",
    empty: "No FYI or resolved items.",
  },
];

const STATE_ORDER: Record<HandoverState, number> = {
  still_open: 0,
  new_tonight: 1,
  newly_resolved: 2,
  resolved_earlier: 3,
};

const isFlagged = (item: HandoverItem) => Boolean(item.flags?.length);

type InspectSource = (refId: string, item: HandoverItem) => void;

export function BriefingView({
  response,
  onInspectSource,
}: {
  response: HandoverResponse;
  onInspectSource: InspectSource;
}) {
  const { items, sources } = response;

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border bg-card px-6 py-12 text-center">
        <Inbox className="size-5 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-sm">No handover items were generated</h2>
        <p className="max-w-md text-sm text-muted-foreground">
          This does not mean the night was all clear. Check any warnings above
          and review the source logs before relying on this handover.
        </p>
      </div>
    );
  }

  const urgentCount = items.filter((item) => item.priority !== "fyi").length;

  return (
    <div className="space-y-6">
      <KpiStrip items={items} />
      {SECTIONS.map((section) => (
        <PrioritySection
          key={section.priority}
          section={section}
          items={items
            .filter((item) => item.priority === section.priority)
            .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state])}
          sources={sources}
          // With nothing more urgent to show, FYI items are the briefing.
          defaultOpen={section.priority !== "fyi" || urgentCount === 0}
          onInspectSource={onInspectSource}
        />
      ))}
    </div>
  );
}

const KPI_GRID =
  "grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5";
const KPI_CELL = "bg-card px-4 py-3 last:col-span-2 sm:last:col-span-1";

function KpiStrip({ items }: { items: HandoverItem[] }) {
  const count = (matches: (item: HandoverItem) => boolean) =>
    items.filter(matches).length;

  const kpis = [
    {
      label: "Act First",
      value: count((item) => item.priority === "act"),
      dot: "bg-red-600",
    },
    {
      label: "Pending",
      value: count((item) => item.priority === "pending"),
      dot: "bg-amber-500",
    },
    {
      label: "FYI",
      value: count((item) => item.priority === "fyi"),
      dot: "bg-zinc-400",
    },
    {
      label: "Newly Resolved",
      value: count((item) => item.state === "newly_resolved"),
      dot: "bg-emerald-600",
    },
    { label: "Flagged", value: count(isFlagged), dot: null },
  ];

  return (
    // The 1px gaps over the border colour draw the dividers, so they stay even when wrapped.
    <dl className={KPI_GRID}>
      {kpis.map(({ label, value, dot }) => (
        <div key={label} className={KPI_CELL}>
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {dot && (
              <span
                className={cn("size-1.5 shrink-0 rounded-full", dot)}
                aria-hidden="true"
              />
            )}
            {label}
          </dt>
          <dd
            className={cn(
              "mt-1 text-xl leading-tight font-semibold tabular-nums",
              value === 0 ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function PrioritySection({
  section,
  items,
  sources,
  defaultOpen,
  onInspectSource,
}: {
  section: (typeof SECTIONS)[number];
  items: HandoverItem[];
  sources: Record<string, HandoverSource>;
  defaultOpen: boolean;
  onInspectSource: InspectSource;
}) {
  const flagged = items.filter(isFlagged).length;

  return (
    <Collapsible defaultOpen={defaultOpen} asChild>
      <section>
        <h2 className="text-[13px]">
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 rounded-md py-1 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
            <ChevronDown
              className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=closed]:-rotate-90"
              aria-hidden="true"
            />
            {section.title}
            <span className="font-mono text-xs font-normal tracking-normal text-muted-foreground tabular-nums">
              {items.length}
            </span>
            {/* Keeps flags discoverable while the section is collapsed. */}
            {flagged > 0 && (
              <span className="text-xs font-normal tracking-normal text-muted-foreground">
                {flagged} flagged
              </span>
            )}
          </CollapsibleTrigger>
        </h2>
        <CollapsibleContent className="pt-2">
          {items.length === 0 ? (
            <p className="rounded-lg border bg-card px-5 py-4 text-sm text-muted-foreground">
              {section.empty}
            </p>
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
              {items.map((item, index) => (
                <li key={`${item.id ?? "item"}-${index}`}>
                  <ItemRow
                    item={item}
                    sources={sources}
                    onInspectSource={onInspectSource}
                  />
                </li>
              ))}
            </ul>
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

function ItemRow({
  item,
  sources,
  onInspectSource,
}: {
  item: HandoverItem;
  sources: Record<string, HandoverSource>;
  onInspectSource: InspectSource;
}) {
  const refs = [...new Set(item.refs)];

  return (
    <article className="px-5 py-4 transition-colors hover:bg-muted/25">
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <StateBadge state={item.state} />
          {item.room && (
            <>
              <Separator />
              <span className="font-mono text-foreground">
                Room {item.room}
              </span>
            </>
          )}
          {item.category && (
            <>
              <Separator />
              <span className="lowercase">
                {item.category.replaceAll("_", " ")}
              </span>
            </>
          )}
        </div>

        {refs.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {refs.map((refId) => (
              <SourceRefButton
                key={refId}
                refId={refId}
                source={
                  Object.hasOwn(sources, refId) ? sources[refId] : undefined
                }
                onClick={() => onInspectSource(refId, item)}
              />
            ))}
            <button
              type="button"
              aria-label={`Inspect evidence (${refs.length})`}
              className="ml-1 min-h-6 cursor-pointer rounded text-xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={() => onInspectSource(refs[0], item)}
            >
              Evidence
            </button>
          </div>
        ) : (
          <p className="text-xs font-medium text-warning">
            No source cited. Verify before acting.
          </p>
        )}
      </div>

      <p className="mt-1.5 max-w-[85ch] text-sm leading-relaxed text-pretty break-words whitespace-pre-line text-foreground">
        {item.text}
      </p>

      <FlagList flags={item.flags} />
    </article>
  );
}

function Separator() {
  return (
    <span className="text-muted-foreground/60" aria-hidden="true">
      ·
    </span>
  );
}

export function BriefingSkeleton() {
  return (
    <div role="status" className="space-y-6">
      <span className="sr-only">Generating handover…</span>
      <div className={KPI_GRID}>
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index} className={KPI_CELL}>
            <Skeleton className="h-4 w-16" />
            <Skeleton className="mt-1.5 h-5 w-6" />
          </div>
        ))}
      </div>
      {[3, 2].map((rows) => (
        <div key={rows} className="space-y-3">
          <Skeleton className="h-4 w-32" />
          <div className="divide-y divide-border rounded-lg border bg-card">
            {Array.from({ length: rows }, (_, index) => (
              <div key={index} className="space-y-2.5 px-5 py-4">
                <div className="flex justify-between gap-4">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-4 w-20" />
                </div>
                <Skeleton className="h-4 w-full max-w-[85ch]" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
