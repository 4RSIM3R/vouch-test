import {
  Building2,
  Calendar,
  Clock,
  FileCode2,
  LayoutList,
  RefreshCw,
  Table2,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import {
  BriefingSkeleton,
  BriefingView,
} from "~/components/handover/briefing-view";
import { EvidenceSheet } from "~/components/handover/evidence-sheet";
import { HandoverTable } from "~/components/handover/handover-table";
import { PayloadSheet } from "~/components/handover/payload-sheet";
import {
  HandoverErrorBanner,
  WarningsBanner,
} from "~/components/handover/warnings-banner";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Separator } from "~/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import {
  HandoverApiError,
  useHandoverQuery,
  useSampleFeed,
} from "~/lib/handover/client";
import type { HandoverItem, HandoverRequest } from "~/lib/handover/types";
import type { Route } from "./+types/home";

export function meta({}: Route.MetaArgs) {
  return [
    { title: "Night-Shift Handover — Vouch Operations" },
    {
      name: "description",
      content:
        "Action-first morning handover with grounded source evidence for front-desk operations.",
    },
  ];
}

function formatMorningLabel(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  if (Number.isNaN(date.getTime())) return isoDate;
  const formatted = new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
  return `${isoDate} (${formatted})`;
}

function toBannerError(error: Error): {
  status?: number;
  message: string;
  details?: string[];
  code?: string;
} {
  if (error instanceof HandoverApiError) {
    return {
      status: error.status || undefined,
      message: error.message,
      details: error.details,
      code: error.code,
    };
  }
  return { message: error.message || "An unexpected error occurred." };
}

export default function Home() {
  const sampleQuery = useSampleFeed();

  const [selectedMorning, setSelectedMorning] = useState<string | null>(null);
  const [customRequest, setCustomRequest] = useState<HandoverRequest | null>(
    null,
  );
  const [activeTab, setActiveTab] = useState<"briefing" | "table">("briefing");

  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [selectedItem, setSelectedItem] = useState<HandoverItem | null>(null);
  const [activeRefId, setActiveRefId] = useState<string | null>(null);
  const [payloadOpen, setPayloadOpen] = useState(false);

  const sampleRequest = useMemo<HandoverRequest | null>(() => {
    if (!sampleQuery.data) return null;
    const morningDate = selectedMorning ?? sampleQuery.data.defaultMorningDate;
    return {
      hotel: sampleQuery.data.hotel,
      events: sampleQuery.data.events,
      proseText: sampleQuery.data.proseText,
      morningDate,
    };
  }, [sampleQuery.data, selectedMorning]);

  const activeRequest = customRequest ?? sampleRequest;
  const isCustomFeed = customRequest !== null;

  const handoverQuery = useHandoverQuery(activeRequest);

  const availableMornings = useMemo(() => {
    const base = sampleQuery.data?.availableMornings ?? [
      "2026-05-30",
      "2026-05-29",
    ];
    if (activeRequest && !base.includes(activeRequest.morningDate)) {
      return [activeRequest.morningDate, ...base];
    }
    return base;
  }, [sampleQuery.data?.availableMornings, activeRequest]);

  const handleMorningChange = useCallback(
    (nextMorning: string) => {
      if (customRequest) {
        setCustomRequest({ ...customRequest, morningDate: nextMorning });
      } else {
        setSelectedMorning(nextMorning);
      }
      setEvidenceOpen(false);
      setSelectedItem(null);
      setActiveRefId(null);
    },
    [customRequest],
  );

  const handleApplyPayload = useCallback(
    (next: HandoverRequest) => {
      // Detect if user reset back to the exact sample feed for a cleaner status badge.
      if (
        sampleQuery.data &&
        next.hotel.id === sampleQuery.data.hotel.id &&
        next.hotel.name === sampleQuery.data.hotel.name &&
        next.hotel.timezone === sampleQuery.data.hotel.timezone &&
        next.proseText === sampleQuery.data.proseText &&
        JSON.stringify(next.events) === JSON.stringify(sampleQuery.data.events)
      ) {
        setCustomRequest(null);
        setSelectedMorning(next.morningDate);
      } else {
        setCustomRequest(next);
      }
      setEvidenceOpen(false);
      setSelectedItem(null);
      setActiveRefId(null);
    },
    [sampleQuery.data],
  );

  const handleInspectSource = useCallback(
    (refId: string, item: HandoverItem) => {
      setSelectedItem(item);
      setActiveRefId(refId);
      setEvidenceOpen(true);
    },
    [],
  );

  const hotel = activeRequest?.hotel ?? sampleQuery.data?.hotel;
  const response = handoverQuery.data;

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b bg-card/95 backdrop-blur supports-[backdrop-filter]:bg-card/85">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <Building2
                className="size-4 shrink-0 text-primary"
                aria-hidden="true"
              />
              <h1 className="truncate text-base font-semibold sm:text-lg">
                {hotel?.name ?? "Night-Shift Handover"}
              </h1>
              {hotel && (
                <Badge
                  variant="secondary"
                  className="font-mono text-[11px] font-normal"
                >
                  {hotel.id} · {hotel.timezone}
                </Badge>
              )}
              {isCustomFeed && (
                <Badge
                  variant="outline"
                  className="border-warning/60 bg-warning-surface text-warning text-[11px]"
                >
                  Custom payload
                </Badge>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <Clock className="size-3.5" aria-hidden="true" />
                Shift cutoff: 07:00 {hotel?.timezone ?? ""}
              </span>
              {response?.meta && (
                <span>
                  {response.meta.eventCount} events included
                  {response.meta.excludedFutureEvents > 0
                    ? ` (${response.meta.excludedFutureEvents} future excluded)`
                    : ""}
                  {" · "}
                  {response.meta.proseChunks} prose excerpts
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <Calendar
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Select
                value={activeRequest?.morningDate ?? ""}
                onValueChange={handleMorningChange}
                disabled={!activeRequest}
              >
                <SelectTrigger
                  aria-label="Select handover morning date"
                  className="w-[268px] bg-background font-mono text-xs"
                >
                  <SelectValue placeholder="Loading mornings..." />
                </SelectTrigger>
                <SelectContent>
                  {availableMornings.map((date) => (
                    <SelectItem key={date} value={date} className="font-mono text-xs">
                      {formatMorningLabel(date)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handoverQuery.refetch()}
              disabled={!activeRequest || handoverQuery.isFetching}
            >
              <RefreshCw
                className={
                  handoverQuery.isFetching ? "size-3.5 animate-spin" : "size-3.5"
                }
                aria-hidden="true"
              />
              {handoverQuery.isFetching ? "Generating..." : "Refresh"}
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setPayloadOpen(true)}
              disabled={!activeRequest}
            >
              <FileCode2 className="size-3.5" aria-hidden="true" />
              Test payload
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-6">
        {sampleQuery.isError && !customRequest && (
          <HandoverErrorBanner
            error={toBannerError(sampleQuery.error)}
            onRetry={() => sampleQuery.refetch()}
            isRetrying={sampleQuery.isFetching}
          />
        )}

        {handoverQuery.isError && (
          <HandoverErrorBanner
            error={toBannerError(handoverQuery.error)}
            onRetry={() => handoverQuery.refetch()}
            isRetrying={handoverQuery.isFetching}
          />
        )}

        {(sampleQuery.isLoading && !customRequest) || handoverQuery.isLoading ? (
          <div aria-live="polite" aria-busy="true" className="space-y-3">
            <p className="text-xs font-medium text-muted-foreground">
              Generating grounded handover via POST /handover...
            </p>
            <BriefingSkeleton />
          </div>
        ) : null}

        {response && !handoverQuery.isLoading && (
          <div className="space-y-5">
            {handoverQuery.isFetching && (
              <div
                aria-live="polite"
                className="flex items-center gap-2 rounded-md border bg-info-surface px-3 py-2 text-xs text-info"
              >
                <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
                Refreshing handover for {activeRequest?.morningDate}...
              </div>
            )}

            <WarningsBanner warnings={response.warnings} />

            <Tabs
              value={activeTab}
              onValueChange={(v) => setActiveTab(v as "briefing" | "table")}
              className="space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <TabsList>
                  <TabsTrigger value="briefing" className="gap-1.5">
                    <LayoutList className="size-3.5" aria-hidden="true" />
                    Morning Briefing
                  </TabsTrigger>
                  <TabsTrigger value="table" className="gap-1.5">
                    <Table2 className="size-3.5" aria-hidden="true" />
                    Operations Table
                    <Badge
                      variant="secondary"
                      className="ml-1 h-4 px-1.5 font-mono text-[10px]"
                    >
                      {response.items.length}
                    </Badge>
                  </TabsTrigger>
                </TabsList>

                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    Morning:{" "}
                    <strong className="font-mono text-foreground">
                      {response.morningDate}
                    </strong>
                  </span>
                  {response.meta?.mode && (
                    <>
                      <Separator orientation="vertical" className="h-3.5" />
                      <Badge
                        variant={
                          response.meta.mode === "live" ? "default" : "outline"
                        }
                        className="text-[11px]"
                      >
                        {response.meta.mode === "live"
                          ? "Live AI Pipeline"
                          : "Preview Fixture Mode"}
                      </Badge>
                    </>
                  )}
                </div>
              </div>

              <TabsContent value="briefing" className="mt-0">
                <BriefingView
                  key={`${response.morningDate}-${response.meta?.generatedAt ?? ""}`}
                  response={response}
                  onInspectSource={handleInspectSource}
                />
              </TabsContent>

              <TabsContent value="table" className="mt-0">
                <HandoverTable
                  items={response.items}
                  sources={response.sources}
                  onInspectSource={handleInspectSource}
                />
              </TabsContent>
            </Tabs>
          </div>
        )}
      </main>

      <EvidenceSheet
        open={evidenceOpen}
        onOpenChange={setEvidenceOpen}
        item={selectedItem}
        activeRefId={activeRefId}
        sources={response?.sources ?? {}}
        onSelectRef={setActiveRefId}
      />

      {activeRequest && (
        <PayloadSheet
          open={payloadOpen}
          onOpenChange={setPayloadOpen}
          request={activeRequest}
          sampleRequest={sampleRequest}
          onApply={handleApplyPayload}
          isSubmitting={handoverQuery.isFetching}
        />
      )}
    </div>
  );
}
