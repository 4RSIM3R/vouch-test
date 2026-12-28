import {
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronsUpDownIcon,
  FlagIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { createContext, useContext, useMemo, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";
import type {
  HandoverItem,
  HandoverPriority,
  HandoverSource,
  HandoverState,
} from "~/lib/handover/types";
import { cn } from "~/lib/utils";

export interface HandoverTableProps {
  items: HandoverItem[];
  sources: Record<string, HandoverSource>;
  onInspectSource: (refId: string, item: HandoverItem) => void;
}

interface BadgeMeta {
  label: string;
  /** Operational sort order: lowest needs attention first. */
  rank: number;
  className: string;
}

const PRIORITY_META: Record<HandoverPriority, BadgeMeta> = {
  act: {
    label: "Act First",
    rank: 0,
    className: "bg-destructive text-destructive-foreground",
  },
  pending: {
    label: "Pending",
    rank: 1,
    className: "border-warning/40 bg-warning-surface text-warning",
  },
  fyi: {
    label: "FYI",
    rank: 2,
    className: "border-border bg-muted text-muted-foreground",
  },
};

const STATE_META: Record<HandoverState, BadgeMeta> = {
  still_open: {
    label: "Still open",
    rank: 0,
    className: "border-destructive/40 bg-destructive-surface text-destructive",
  },
  new_tonight: {
    label: "New tonight",
    rank: 1,
    className: "border-info/40 bg-info-surface text-info",
  },
  newly_resolved: {
    label: "Newly resolved",
    rank: 2,
    className: "border-success/40 bg-success-surface text-success",
  },
  resolved_earlier: {
    label: "Resolved earlier",
    rank: 3,
    className: "border-border bg-muted text-muted-foreground",
  },
};

const PRIORITIES = Object.keys(PRIORITY_META) as HandoverPriority[];
const STATES = Object.keys(STATE_META) as HandoverState[];

type SourceContextValue = Pick<HandoverTableProps, "sources" | "onInspectSource">;

/**
 * Lets the columns live at module scope. Rebuilding them whenever the parent passes a new
 * callback would remount every cell and drop keyboard focus from the ref button just used.
 */
const SourceContext = createContext<SourceContextValue | null>(null);

function SourceRefs({ item }: { item: HandoverItem }) {
  const context = useContext(SourceContext);
  if (!context || item.refs.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {[...new Set(item.refs)].map((refId) => {
        const found = Object.hasOwn(context.sources, refId);
        return (
          <Button
            key={refId}
            type="button"
            variant="outline"
            size="xs"
            className={cn("font-mono", !found && "border-dashed text-muted-foreground")}
            title={found ? "Inspect source" : "Source text was not returned"}
            aria-label={`Inspect source ${refId}`}
            onClick={() => context.onInspectSource(refId, item)}
          >
            {refId}
          </Button>
        );
      })}
    </div>
  );
}

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});

const columnHelper = createColumnHelper<typeof features, HandoverItem>();

const columns = columnHelper.columns([
  columnHelper.accessor((item) => PRIORITY_META[item.priority].rank, {
    id: "priority",
    header: "Priority",
    sortFn: "basic",
    cell: ({ row }) => {
      const meta = PRIORITY_META[row.original.priority];
      return <Badge className={meta.className}>{meta.label}</Badge>;
    },
  }),
  columnHelper.accessor((item) => STATE_META[item.state].rank, {
    id: "state",
    header: "State",
    sortFn: "basic",
    cell: ({ row }) => {
      const meta = STATE_META[row.original.state];
      return <Badge className={meta.className}>{meta.label}</Badge>;
    },
  }),
  columnHelper.accessor((item) => item.room || undefined, {
    id: "room",
    header: "Room",
    sortFn: "alphanumeric",
    sortUndefined: "last",
    cell: ({ row }) =>
      row.original.room ? (
        <Badge variant="outline" className="rounded-sm font-mono">
          {row.original.room}
        </Badge>
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  }),
  columnHelper.display({
    id: "item",
    header: "Handover Item & Flags",
    cell: ({ row }) => {
      const { text, flags } = row.original;
      return (
        <div className="space-y-1.5">
          <p className="leading-relaxed break-words whitespace-pre-line">{text}</p>
          {flags?.length ? (
            <ul className="flex flex-wrap gap-1" aria-label="Flags">
              {flags.map((flag, index) => (
                <li
                  key={index}
                  className="inline-flex items-start gap-1 rounded-sm border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-xs text-warning"
                >
                  <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
                  <span className="min-w-0 break-words">{flag}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      );
    },
  }),
  columnHelper.display({
    id: "sources",
    header: "Sources",
    cell: ({ row }) => <SourceRefs item={row.original} />,
  }),
]);

const COLUMN_CLASS: Record<string, string> = {
  item: "min-w-80 whitespace-normal",
  sources: "min-w-36 whitespace-normal",
};

const INITIAL_STATE = { sorting: [{ id: "priority", desc: false }] };

const SORT_ICON = { asc: ArrowUpIcon, desc: ArrowDownIcon, none: ChevronsUpDownIcon };
const ARIA_SORT = { asc: "ascending", desc: "descending", none: "none" } as const;

function matchesSearch(item: HandoverItem, query: string): boolean {
  return [item.text, item.room, item.category, ...(item.flags ?? []), ...item.refs].some(
    (value) => value?.toLowerCase().includes(query),
  );
}

export function HandoverTable({ items, sources, onInspectSource }: HandoverTableProps) {
  const [search, setSearch] = useState("");
  const [priority, setPriority] = useState<HandoverPriority | "all">("all");
  const [state, setState] = useState<HandoverState | "all">("all");
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  const query = search.trim().toLowerCase();
  const hasFilters = query !== "" || priority !== "all" || state !== "all" || flaggedOnly;

  const data = useMemo(
    () =>
      items.filter(
        (item) =>
          (priority === "all" || item.priority === priority) &&
          (state === "all" || item.state === state) &&
          (!flaggedOnly || Boolean(item.flags?.length)) &&
          (query === "" || matchesSearch(item, query)),
      ),
    [items, priority, state, flaggedOnly, query],
  );

  const table = useTable({
    features,
    columns,
    data,
    initialState: INITIAL_STATE,
    sortDescFirst: false,
  });

  const sourceContext = useMemo(
    () => ({ sources, onInspectSource }),
    [sources, onInspectSource],
  );

  const clearFilters = () => {
    setSearch("");
    setPriority("all");
    setState("all");
    setFlaggedOnly(false);
  };

  const rows = table.getRowModel().rows;

  return (
    <SourceContext value={sourceContext}>
      <section aria-label="Handover items" className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-72">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search text, room, flag or ref"
              aria-label="Search handover items"
              className="pl-8"
            />
          </div>

          <Select
            value={priority}
            onValueChange={(value) => setPriority(value as HandoverPriority | "all")}
          >
            <SelectTrigger aria-label="Filter by priority">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              <SelectItem value="all">All priorities</SelectItem>
              {PRIORITIES.map((value) => (
                <SelectItem key={value} value={value}>
                  {PRIORITY_META[value].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={state}
            onValueChange={(value) => setState(value as HandoverState | "all")}
          >
            <SelectTrigger aria-label="Filter by state">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              <SelectItem value="all">All states</SelectItem>
              {STATES.map((value) => (
                <SelectItem key={value} value={value}>
                  {STATE_META[value].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            type="button"
            variant={flaggedOnly ? "default" : "outline"}
            aria-pressed={flaggedOnly}
            onClick={() => setFlaggedOnly((current) => !current)}
          >
            <FlagIcon aria-hidden />
            Flagged only
          </Button>

          {hasFilters && (
            <Button type="button" variant="ghost" onClick={clearFilters}>
              <XIcon aria-hidden />
              Clear filters
            </Button>
          )}

          <p
            className="text-sm text-muted-foreground tabular-nums sm:ml-auto"
            aria-live="polite"
          >
            Showing {data.length} of {items.length} items
          </p>
        </div>

        <div className="overflow-hidden rounded-lg border bg-card">
          <Table>
            <TableHeader className="bg-muted">
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => {
                    const { column } = header;
                    if (!column.getCanSort()) {
                      return (
                        <TableHead key={header.id} className="px-3">
                          <table.FlexRender header={header} />
                        </TableHead>
                      );
                    }
                    const direction = column.getIsSorted() || "none";
                    const SortIcon = SORT_ICON[direction];
                    return (
                      <TableHead
                        key={header.id}
                        className="px-3"
                        aria-sort={ARIA_SORT[direction]}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="-ml-2.5"
                          onClick={column.getToggleSortingHandler()}
                        >
                          <table.FlexRender header={header} />
                          <SortIcon
                            className={cn(direction === "none" && "text-muted-foreground")}
                            aria-hidden
                          />
                        </Button>
                      </TableHead>
                    );
                  })}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {rows.length > 0 ? (
                rows.map((row) => (
                  <TableRow key={row.id}>
                    {row.getAllCells().map((cell) => (
                      <TableCell
                        key={cell.id}
                        className={cn("px-3 py-2.5 align-top", COLUMN_CLASS[cell.column.id])}
                      >
                        <table.FlexRender cell={cell} />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell
                    colSpan={columns.length}
                    className="h-28 text-center whitespace-normal text-muted-foreground"
                  >
                    {items.length === 0
                      ? "This handover has no items."
                      : "No items match the current filters."}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </section>
    </SourceContext>
  );
}
