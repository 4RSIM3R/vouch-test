import { ChevronDown, FileSearch, Inbox, TriangleAlert } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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
  accent: string;
  count: string;
}[] = [
  {
    priority: "act",
    title: "Act First",
    empty: "No items were classed as urgent.",
    accent: "border-l-destructive",
    count: "bg-destructive text-destructive-foreground",
  },
  {
    priority: "pending",
    title: "Pending Follow-up",
    empty: "No items were classed as pending.",
    accent: "border-l-warning",
    count: "bg-warning text-warning-foreground",
  },
  {
    priority: "fyi",
    title: "FYI & Resolved",
    empty: "No FYI or resolved items.",
    accent: "border-l-info/50",
    count: "bg-secondary text-secondary-foreground",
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
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed bg-card px-6 py-12 text-center">
        <Inbox className="size-8 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-base">No handover items were generated</h2>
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

function KpiStrip({ items }: { items: HandoverItem[] }) {
  const count = (matches: (item: HandoverItem) => boolean) =>
    items.filter(matches).length;

  const kpis = [
    {
      label: "Act First",
      value: count((item) => item.priority === "act"),
      tone: "text-destructive",
    },
    {
      label: "Pending",
      value: count((item) => item.priority === "pending"),
      tone: "text-warning",
    },
    {
      label: "FYI",
      value: count((item) => item.priority === "fyi"),
      tone: "text-foreground",
    },
    {
      label: "Newly Resolved",
      value: count((item) => item.state === "newly_resolved"),
      tone: "text-success",
    },
    { label: "Flagged", value: count(isFlagged), tone: "text-warning" },
  ];

  return (
    <dl className="flex flex-wrap gap-x-8 gap-y-3 rounded-lg border bg-card px-4 py-3">
      {kpis.map(({ label, value, tone }) => (
        <div key={label} className="flex flex-col-reverse">
          <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
          <dd
            className={cn(
              "text-2xl leading-tight font-semibold tabular-nums",
              value === 0 ? "text-muted-foreground" : tone,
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
        <h2 className="text-lg">
          <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 rounded-md py-1 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
            <ChevronDown
              className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=closed]:-rotate-90"
              aria-hidden="true"
            />
            {section.title}
            <Badge
              className={cn(
                "tabular-nums",
                items.length > 0
                  ? section.count
                  : "bg-muted text-muted-foreground",
              )}
            >
              {items.length}
            </Badge>
            {/* Keeps flags discoverable while the section is collapsed. */}
            {flagged > 0 && (
              <span className="inline-flex items-center gap-1 text-xs font-medium tracking-normal text-warning">
                <TriangleAlert className="size-3" aria-hidden="true" />
                {flagged} flagged
              </span>
            )}
          </CollapsibleTrigger>
        </h2>
        <CollapsibleContent className="pt-2">
          {items.length === 0 ? (
            <p className="pl-6 text-sm text-muted-foreground">
              {section.empty}
            </p>
          ) : (
            <ul className="space-y-3">
              {items.map((item, index) => (
                <li key={`${item.id ?? "item"}-${index}`}>
                  <ItemCard
                    item={item}
                    accent={section.accent}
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

function ItemCard({
  item,
  accent,
  sources,
  onInspectSource,
}: {
  item: HandoverItem;
  accent: string;
  sources: Record<string, HandoverSource>;
  onInspectSource: InspectSource;
}) {
  const refs = [...new Set(item.refs)];

  return (
    <article
      className={cn(
        "space-y-2.5 rounded-lg border border-l-4 bg-card px-4 py-3",
        accent,
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <StateBadge state={item.state} />
        {item.room && (
          <Badge variant="outline" className="font-semibold tabular-nums">
            Room {item.room}
          </Badge>
        )}
        {item.category && (
          <Badge variant="secondary">{item.category.replaceAll("_", " ")}</Badge>
        )}
      </div>

      <p className="text-base leading-normal break-words whitespace-pre-line">
        {item.text}
      </p>

      <FlagList flags={item.flags} />

      {refs.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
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
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto text-muted-foreground"
            onClick={() => onInspectSource(refs[0], item)}
          >
            <FileSearch aria-hidden="true" />
            Inspect evidence ({refs.length})
          </Button>
        </div>
      ) : (
        <p className="text-sm font-medium text-warning">
          No source cited. Verify before acting.
        </p>
      )}
    </article>
  );
}

export function BriefingSkeleton() {
  return (
    <div role="status" className="space-y-6">
      <span className="sr-only">Generating handover…</span>
      <div className="flex flex-wrap gap-x-8 gap-y-3 rounded-lg border bg-card px-4 py-3">
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index} className="space-y-1.5">
            <Skeleton className="h-7 w-8" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
      {["border-l-destructive/40", "border-l-warning/40"].map((accent) => (
        <div key={accent} className="space-y-3">
          <Skeleton className="h-6 w-40" />
          {[0, 1].map((card) => (
            <div
              key={card}
              className={cn(
                "space-y-3 rounded-lg border border-l-4 bg-card px-4 py-3",
                accent,
              )}
            >
              <div className="flex gap-1.5">
                <Skeleton className="h-5 w-20 rounded-full" />
                <Skeleton className="h-5 w-20 rounded-full" />
              </div>
              <Skeleton className="h-5 w-full" />
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-7 w-24" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
