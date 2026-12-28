/**
 * Handover pipeline: window the input, date any undated prose, synthesize a draft, then verify it
 * against its sources.
 */

import type { HandoverRequest, HandoverResponse } from "../types";
import { getDefaultLlmGate, type ConcurrencyGate } from "./concurrency-gate";
import { GroundingVerificationError } from "./errors";
import {
  verifyAndAssembleHandover,
  type AllowedSourceEntry,
  type VerifiedHandoverResult,
} from "./grounding-verifier";
import { createRequestLogger } from "./logger";
import { chunkProseLog, type ProseChunk } from "./prose-chunker";
import {
  AnthropicProseDateResolver,
  applyResolvedProseDates,
  type ProseDateResolver,
} from "./prose-date-resolver";
import {
  AnthropicHandoverSynthesizer,
  type HandoverSynthesizer,
  type SynthesizerInput,
} from "./synthesizer";
import { prepareEventWindow, type WindowedEvent } from "./time-window";

export interface GenerateHandoverOptions {
  synthesizer?: HandoverSynthesizer;
  /** Used only when the log contains prose that the chunker could not date. */
  proseDateResolver?: ProseDateResolver;
  requestId?: string;
  /** Extra synthesis attempts after a draft fails grounding verification. */
  maxRepairAttempts?: number;
  /** Cancels queued or running model work when the client disconnects. */
  signal?: AbortSignal;
  /** Defaults to the process-wide gate, or to none when a `synthesizer` is injected. */
  concurrencyGate?: ConcurrencyGate;
}

export async function generateHandover(
  request: HandoverRequest,
  options: GenerateHandoverOptions = {},
): Promise<HandoverResponse> {
  const { hotel, morningDate } = request;
  const { requestId = crypto.randomUUID(), maxRepairAttempts = 1, signal } = options;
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

  const submittedAt = Date.now();
  const generate = async (): Promise<HandoverResponse> => {
    const queueWaitMs = Date.now() - submittedAt;
    let includedProseChunks = proseResult.included;
    let excludedFutureProseChunks = proseResult.excludedFuture.length;
    let excludedInferredFutureProseChunks = 0;
    let remainingUndatedCount = 0;
    let resolvedUndatedProseChunks = 0;
    let dateResolverModel: string | undefined;
    // Summed across every model call, so the log shows what the request really cost.
    let inputTokens = 0;
    let outputTokens = 0;

    if (proseResult.undatedChunkCount > 0) {
      const resolver = options.proseDateResolver ?? new AnthropicProseDateResolver();
      const resolution = await resolver.resolveDates({
        hotel,
        morningDate,
        chunks: proseResult.included.filter((chunk) => chunk.bucket === "undated"),
        signal,
      });
      const applied = applyResolvedProseDates(proseResult.included, resolution.dates, morningDate);
      includedProseChunks = applied.included;
      excludedInferredFutureProseChunks = applied.excludedFuture.length;
      excludedFutureProseChunks += excludedInferredFutureProseChunks;
      remainingUndatedCount = applied.remainingUndatedCount;
      resolvedUndatedProseChunks = applied.resolvedCount;
      dateResolverModel = resolution.model;
      inputTokens += resolution.usage?.inputTokens ?? 0;
      outputTokens += resolution.usage?.outputTokens ?? 0;
    }

    if (eventWindow.included.length === 0 && includedProseChunks.length === 0) {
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
          resolvedUndatedProseChunks,
          dateResolverModel,
          inputTokens,
          outputTokens,
          reason,
          durationMs: Date.now() - startedAt,
        },
      );
      return emptyHandover(request, excludedFutureEvents, [
        `${reason}; verify the feed and the selected morning.`,
      ]);
    }

    const { events, renamedCount } = withUniqueIds(eventWindow.included, includedProseChunks);
    const allowedSources = buildAllowedSources(events, includedProseChunks);

    const synthesizer = options.synthesizer ?? new AnthropicHandoverSynthesizer();
    const synthesizerInput: SynthesizerInput = {
      hotel,
      morningDate,
      previousMorningDate: eventWindow.previousMorningDate,
      shiftEndIso: eventWindow.shiftEndIso,
      tonightStartIso: eventWindow.tonightStartIso,
      events,
      proseChunks: includedProseChunks,
      excludedFutureEvents,
      excludedFutureProseChunks,
      signal,
    };

    let verified: VerifiedHandoverResult;
    let model: string;
    let repairFeedback: string | undefined;

    for (let attempt = 0; ; attempt++) {
      const result = await synthesizer.synthesize({ ...synthesizerInput, repairFeedback });
      model = result.model;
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
            proseChunks: includedProseChunks.length,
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
          effort: synthesizer.effort,
          dateResolverModel,
          resolvedUndatedProseChunks,
          excludedFutureProseChunks,
          queueWaitMs,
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
    if (excludedInferredFutureProseChunks > 0) {
      response.warnings.push(
        `${excludedInferredFutureProseChunks} undated prose excerpt(s) were inferred to be after ${morningDate} and excluded before synthesis; verify the original log if anything appears missing.`,
      );
    }
    if (remainingUndatedCount > 0) {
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
      effort: synthesizer.effort,
      dateResolverModel,
      queueWaitMs,
      inputTokens,
      outputTokens,
      inputEvents: request.events.length,
      includedEvents: events.length,
      excludedFutureEvents,
      includedProseChunks: includedProseChunks.length,
      excludedFutureProseChunks,
      resolvedUndatedProseChunks,
      itemCount: response.items.length,
      warningCount: response.warnings.length,
      droppedRefsCount: audit.droppedRefs.length,
      droppedItemsCount: audit.droppedUngroundedItems.length,
      autoSurfacedCount: audit.autoSurfacedOpenEventIds.length,
      suspectedSuppression: audit.suspectedSuppression,
      durationMs: Date.now() - startedAt,
    });
    return response;
  };

  // With nothing left after the cutoff, `generate` makes no model call and must not queue.
  const needsModel = eventWindow.included.length > 0 || proseResult.included.length > 0;
  const gate =
    options.concurrencyGate ?? (options.synthesizer ? undefined : getDefaultLlmGate());
  if (!needsModel || !gate) return generate();

  // One slot covers dating, synthesis and repair: taking a second slot while holding one could
  // deadlock.
  return (await gate.run(generate, signal)).value;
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
