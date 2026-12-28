/** Handover pipeline: window the input, synthesize a draft, then verify it against its sources. */

import type { HandoverRequest, HandoverResponse } from "../types";
import { GroundingVerificationError } from "./errors";
import {
  verifyAndAssembleHandover,
  type AllowedSourceEntry,
  type VerifiedHandoverResult,
} from "./grounding-verifier";
import { createRequestLogger } from "./logger";
import { chunkProseLog, type ProseChunk } from "./prose-chunker";
import {
  AnthropicHandoverSynthesizer,
  type HandoverSynthesizer,
  type SynthesizerInput,
} from "./synthesizer";
import { prepareEventWindow, type WindowedEvent } from "./time-window";

export interface GenerateHandoverOptions {
  synthesizer?: HandoverSynthesizer;
  requestId?: string;
  /** Extra synthesis attempts after a draft fails grounding verification. */
  maxRepairAttempts?: number;
}

export async function generateHandover(
  request: HandoverRequest,
  options: GenerateHandoverOptions = {},
): Promise<HandoverResponse> {
  const { hotel, morningDate } = request;
  const { requestId = crypto.randomUUID(), maxRepairAttempts = 1 } = options;
  const startedAt = Date.now();
  const logger = createRequestLogger({
    requestId,
    hotelId: hotel.id,
    hotelName: hotel.name,
    morningDate,
    timezone: hotel.timezone,
  });

  if (request.events.length === 0 && request.proseText.trim() === "") {
    logger.info("handover_empty_feed", {
      reason: "No events or prose text supplied",
      durationMs: Date.now() - startedAt,
    });
    return emptyHandover(request, 0, ["No input received; verify the feed."]);
  }

  const eventWindow = prepareEventWindow(request.events, morningDate, hotel.timezone);
  const proseResult = chunkProseLog(request.proseText, morningDate);
  const excludedFutureEvents = eventWindow.excludedFuture.length;
  const excludedFutureProseChunks = proseResult.excludedFuture.length;

  if (eventWindow.included.length === 0 && proseResult.included.length === 0) {
    const excludedCount = excludedFutureEvents + excludedFutureProseChunks;
    // Prose made up only of headings leaves nothing to report and nothing excluded.
    const reason =
      excludedCount > 0
        ? "All supplied entries occurred after the 07:00 shift cutoff"
        : "The supplied prose contained no log entries";
    logger.info(
      excludedCount > 0 ? "handover_all_entries_after_cutoff" : "handover_no_usable_entries",
      {
        excludedFutureEvents,
        excludedFutureProseChunks,
        reason,
        durationMs: Date.now() - startedAt,
      },
    );
    return emptyHandover(request, excludedFutureEvents, [
      `${reason}; verify the feed and the selected morning.`,
    ]);
  }

  const { events, renamedCount } = withUniqueIds(eventWindow.included, proseResult.included);
  const allowedSources = buildAllowedSources(events, proseResult.included);

  const synthesizer = options.synthesizer ?? new AnthropicHandoverSynthesizer();
  const synthesizerInput: SynthesizerInput = {
    hotel,
    morningDate,
    previousMorningDate: eventWindow.previousMorningDate,
    shiftEndIso: eventWindow.shiftEndIso,
    tonightStartIso: eventWindow.tonightStartIso,
    events,
    proseChunks: proseResult.included,
    excludedFutureEvents,
    excludedFutureProseChunks,
  };

  let verified: VerifiedHandoverResult;
  let model: string;
  let inputTokens = 0;
  let outputTokens = 0;
  let repairFeedback: string | undefined;

  for (let attempt = 0; ; attempt++) {
    const result = await synthesizer.synthesize({ ...synthesizerInput, repairFeedback });
    model = result.model;
    // Summed across attempts, so the log shows what the request really cost.
    inputTokens += result.usage?.inputTokens ?? 0;
    outputTokens += result.usage?.outputTokens ?? 0;

    try {
      verified = verifyAndAssembleHandover({
        hotel,
        morningDate,
        raw: result.raw,
        allowedSources,
        meta: {
          eventCount: events.length,
          excludedFutureEvents,
          proseChunks: proseResult.included.length,
          mode: "live",
        },
      });
      break;
    } catch (error) {
      if (!(error instanceof GroundingVerificationError)) throw error;
      const failure = {
        reason: error.message,
        code: error.code,
        details: error.details,
        attempt: attempt + 1,
        model,
        inputTokens,
        outputTokens,
        durationMs: Date.now() - startedAt,
      };
      if (attempt >= maxRepairAttempts) {
        logger.error("handover_generation_failed", failure);
        throw error;
      }
      logger.warn("handover_grounding_retry", failure);
      repairFeedback = describeGroundingFailure(error);
    }
  }

  const { response, audit } = verified;
  if (proseResult.undatedChunkCount > 0) {
    response.warnings.push(
      "Some prose log entries had no recognizable shift date header; verify timing against original excerpts.",
    );
  }
  if (renamedCount > 0) {
    response.warnings.push(
      `${renamedCount} event(s) reused an existing source ID and were given a "#" suffix so that each record stays traceable.`,
    );
  }

  logger.info("handover_generated", {
    reason: "ok",
    mode: "live",
    model,
    inputTokens,
    outputTokens,
    inputEvents: request.events.length,
    includedEvents: events.length,
    excludedFutureEvents,
    includedProseChunks: proseResult.included.length,
    excludedFutureProseChunks,
    itemCount: response.items.length,
    warningCount: response.warnings.length,
    droppedRefsCount: audit.droppedRefs.length,
    droppedItemsCount: audit.droppedUngroundedItems.length,
    autoSurfacedCount: audit.autoSurfacedOpenEventIds.length,
    suspectedSuppression: audit.suspectedSuppression,
    durationMs: Date.now() - startedAt,
  });
  return response;
}

function emptyHandover(
  { hotel, morningDate }: HandoverRequest,
  excludedFutureEvents: number,
  warnings: string[],
): HandoverResponse {
  return {
    morningDate,
    hotel,
    items: [],
    sources: {},
    warnings,
    meta: {
      eventCount: 0,
      excludedFutureEvents,
      proseChunks: 0,
      generatedAt: new Date().toISOString(),
      mode: "live",
    },
  };
}

/** Without this, a reused ID would overwrite another record, which could hide an open issue. */
function withUniqueIds(
  events: WindowedEvent[],
  proseChunks: ProseChunk[],
): { events: WindowedEvent[]; renamedCount: number } {
  const used = new Set(proseChunks.map((chunk) => chunk.id));
  const reserved = new Set([...used, ...events.map(({ event }) => event.id)]);
  let renamedCount = 0;

  const unique = events.map((entry) => {
    let { id } = entry.event;
    if (used.has(id)) {
      let suffix = 2;
      while (reserved.has(`${id}#${suffix}`)) suffix++;
      id = `${id}#${suffix}`;
      reserved.add(id);
      renamedCount++;
    }
    used.add(id);
    return id === entry.event.id ? entry : { ...entry, event: { ...entry.event, id } };
  });
  return { events: unique, renamedCount };
}

/** The only sources a handover may cite. Text is copied verbatim from the request. */
function buildAllowedSources(
  events: WindowedEvent[],
  proseChunks: ProseChunk[],
): Map<string, AllowedSourceEntry> {
  const sources = new Map<string, AllowedSourceEntry>();
  for (const { event, bucket } of events) {
    sources.set(event.id, {
      id: event.id,
      bucket,
      status: event.status,
      source: {
        text: event.description,
        kind: "event",
        timestamp: event.timestamp,
        room: event.room,
        guest: event.guest,
        type: event.type,
        status: event.status,
      },
    });
  }
  for (const chunk of proseChunks) {
    sources.set(chunk.id, {
      id: chunk.id,
      bucket: chunk.bucket,
      source: { text: chunk.text, kind: "prose", shiftLabel: chunk.shiftLabel },
    });
  }
  return sources;
}

function describeGroundingFailure(error: GroundingVerificationError): string {
  return [
    error.message,
    ...(error.details ?? []),
    "Cite only IDs that appear in the supplied records, copied exactly, and give every item at least one.",
    "Report every open issue. Do not return an empty handover while records are supplied.",
  ].join("\n");
}
