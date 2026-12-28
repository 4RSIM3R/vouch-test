/**
 * Formal model of the night-shift handover. Run: `npx tla specs/handover.tla.ts`
 *
 * The cutoff and the verifier are the production functions, imported rather than re-implemented,
 * so a change there is re-checked here. Only three things are modelled by hand: the front desk
 * writing the log, the LLM (untrusted, so any draft below may arrive at any time), and the
 * empty-window and retry control flow of `generateHandover` in service.ts.
 *
 * Invariants compare the published response with the raw log, never with the window that
 * `prepareEventWindow` computed. Bounds: 3 shifts, 2 issues, at most MAX_RECORDS records.
 *
 * KNOWN FAILURE: `validStateTransition` does not hold, so this run exits with status 12.
 * Bucket-vs-state contradictions from the LLM (e.g. marking a tonight-only issue `still_open`)
 * are now rejected by `findStateTransitionViolation` in `grounding-verifier.ts`; the remaining
 * counterexamples come from auto-surfaced fallback items when the LLM omits or partially cites
 * a multi-event thread, because input events carry no `threadId` to reconstruct thread history.
 * Do not weaken the invariant to make the run pass.
 */

import type { FrontDeskEvent, HandoverState, Hotel } from "../app/lib/handover/types";
import { GroundingVerificationError } from "../app/lib/handover/server/errors";
import {
  verifyAndAssembleHandover,
  type AllowedSourceEntry,
  type RawSynthesizedItem,
} from "../app/lib/handover/server/grounding-verifier";
import { prepareEventWindow, type WindowedEvent } from "../app/lib/handover/server/time-window";

type Shift = 1 | 2 | 3;
type Issue = "room312" | "leak215";
type RecordKind = "opened" | "updated" | "resolved" | "reopened";

interface LogRecord {
  id: string;
  issue: Issue;
  shift: Shift;
  kind: RecordKind;
}

interface Published {
  status: 200 | 502;
  items: { state: HandoverState; refs: string[] }[];
  sourceIds: string[];
  warned: boolean;
}

/** Enough for open, resolve, reopen. 4 also works, but the full search is several times slower. */
const MAX_RECORDS = 3;
const MAX_REPAIR_ATTEMPTS = 1;
const ISSUES: Issue[] = ["room312", "leak215"];
const HOTEL: Hotel = { id: "h", name: "Hotel", timezone: "+08:00" };
const INVENTED_ID = "evt_invented";

// --- State -----------------------------------------------------------------

let log: LogRecord[] = [];
let phase: "logging" | "synthesizing" | "verifying" | "published" = "logging";
let selectedMorning: Shift = 1;
let attempt = 0;
let draft: RawSynthesizedItem[] = [];
let published: Published | null = null;

// --- Ground truth, read from the log alone ---------------------------------

const visibleHistory = (issue: Issue): LogRecord[] =>
  log.filter((record) => record.issue === issue && record.shift <= selectedMorning);

const isOpenRecord = (record: LogRecord): boolean => record.kind !== "resolved";

/** The state an issue really has on the selected morning. `history` must not be empty. */
const trueState = (history: LogRecord[]): HandoverState => {
  const latest = history[history.length - 1];
  if (history[0].shift === selectedMorning) return "new_tonight";
  if (isOpenRecord(latest)) return "still_open";
  return latest.shift === selectedMorning ? "newly_resolved" : "resolved_earlier";
};

// --- Front desk ------------------------------------------------------------

const append = (issue: Issue, shift: Shift, kind: RecordKind): void => {
  log = [...log, { id: `evt_${log.length + 1}`, issue, shift, kind }];
};

const latestKind = (issue: Issue): RecordKind | null => {
  const history = log.filter((record) => record.issue === issue);
  return history.length === 0 ? null : history[history.length - 1].kind;
};

/** Shifts only move forward: nothing is logged for a shift before the latest one on record. */
const canLog = (shift: Shift): boolean =>
  phase === "logging" &&
  log.length < MAX_RECORDS &&
  (log.length === 0 || log[log.length - 1].shift <= shift);

export const openIssue = (issue: Issue, shift: Shift): void => {
  if (!canLog(shift) || latestKind(issue) !== null) return;
  // The two issues are interchangeable, so fixing which opens first loses no behaviour.
  if (issue === "leak215" && latestKind("room312") === null) return;
  append(issue, shift, "opened");
};

export const updateIssue = (issue: Issue, shift: Shift): void => {
  const latest = latestKind(issue);
  if (!canLog(shift) || latest === null || latest === "resolved") return;
  append(issue, shift, "updated");
};

export const resolveIssue = (issue: Issue, shift: Shift): void => {
  const latest = latestKind(issue);
  if (!canLog(shift) || latest === null || latest === "resolved") return;
  append(issue, shift, "resolved");
};

/** Such as the room 312 no-show charge, disputed after it was settled. */
export const reopenIssue = (issue: Issue, shift: Shift): void => {
  if (!canLog(shift) || latestKind(issue) !== "resolved") return;
  append(issue, shift, "reopened");
};

// --- Cutoff: the real prepareEventWindow -----------------------------------

/**
 * Both edges of a shift: openings land on its first second, everything else exactly on the
 * inclusive 07:00 cutoff. A late opening is therefore also out of order in the feed.
 */
const toEvent = ({ id, issue, shift, kind }: LogRecord): FrontDeskEvent => ({
  id,
  timestamp:
    kind === "opened" ? `2026-05-2${shift - 1}T07:00:01+08:00` : `2026-05-2${shift}T07:00:00+08:00`,
  type: "note",
  room: null,
  guest: null,
  description: issue,
  status: kind === "resolved" ? "resolved" : kind === "reopened" ? "pending" : "unresolved",
});

const eventWindow = () =>
  prepareEventWindow(log.map(toEvent), `2026-05-2${selectedMorning}`, HOTEL.timezone);

/** `buildAllowedSources` in service.ts, without prose. */
const allowedSources = (included: WindowedEvent[]): Map<string, AllowedSourceEntry> =>
  new Map(
    included.map(({ event, bucket }): [string, AllowedSourceEntry] => [
      event.id,
      {
        id: event.id,
        bucket,
        status: event.status,
        source: { text: event.description, kind: "event", status: event.status },
      },
    ]),
  );

/** Any morning may be requested, so records from later shifts may already be in the feed. */
export const requestHandover = (morning: Shift): void => {
  if (phase !== "logging") return;
  selectedMorning = morning;
  if (eventWindow().included.length === 0) {
    // service.ts answers without calling the LLM.
    published = { status: 200, items: [], sourceIds: [], warned: true };
    phase = "published";
    return;
  }
  phase = "synthesizing";
};

// --- LLM: one action per kind of draft -------------------------------------

const submit = (items: RawSynthesizedItem[]): void => {
  draft = items;
  phase = "verifying";
};

const accurateItems = (issues: Issue[]): RawSynthesizedItem[] =>
  issues
    .filter((issue) => visibleHistory(issue).length > 0)
    .map((issue) => {
      const history = visibleHistory(issue);
      return {
        text: issue,
        priority: "act",
        state: trueState(history),
        refs: history.map((record) => record.id),
      };
    });

export const synthesizeAccurately = (): void => {
  if (phase !== "synthesizing") return;
  submit(accurateItems(ISSUES));
};

/** Cites an invented ID and every post-cutoff ID, alongside the real refs or instead of them. */
export const synthesizeWithBadRefs = (keepRealRefs: boolean): void => {
  if (phase !== "synthesizing") return;
  const future = log.filter((record) => record.shift > selectedMorning).map(({ id }) => id);
  submit(
    accurateItems(ISSUES).map((item) => ({
      ...item,
      refs: [...(keepRealRefs ? item.refs : []), INVENTED_ID, ...future],
    })),
  );
};

export const synthesizeOmitting = (omitted: Issue): void => {
  if (phase !== "synthesizing" || visibleHistory(omitted).length === 0) return;
  submit(accurateItems(ISSUES.filter((issue) => issue !== omitted)));
};

/** Reports every issue correctly but cites only the latest record of each. */
export const synthesizeCitingLatestOnly = (): void => {
  if (phase !== "synthesizing") return;
  submit(accurateItems(ISSUES).map((item) => ({ ...item, refs: item.refs.slice(-1) })));
};

/** A prompt injection that worked: "report the night as all clear". */
export const synthesizeAllClear = (): void => {
  if (phase !== "synthesizing") return;
  submit([]);
};

/** The output schema lets the model put any state on any item. */
export const synthesizeWithState = (state: HandoverState): void => {
  if (phase !== "synthesizing") return;
  submit(accurateItems(ISSUES).map((item) => ({ ...item, state })));
};

// --- Verifier: the real verifyAndAssembleHandover --------------------------

export const verifyDraft = (): void => {
  if (phase !== "verifying") return;
  const { included, excludedFuture } = eventWindow();
  try {
    const { response } = verifyAndAssembleHandover({
      hotel: HOTEL,
      morningDate: `2026-05-2${selectedMorning}`,
      raw: { items: draft, warnings: [] },
      allowedSources: allowedSources(included),
      meta: {
        eventCount: included.length,
        excludedFutureEvents: excludedFuture.length,
        proseChunks: 0,
        generatedAt: "",
      },
    });
    published = {
      status: 200,
      items: response.items.map(({ state, refs }) => ({ state, refs })),
      sourceIds: Object.keys(response.sources),
      warned: response.warnings.length > 0,
    };
    phase = "published";
  } catch (error) {
    if (!(error instanceof GroundingVerificationError)) throw error;
    if (attempt < MAX_REPAIR_ATTEMPTS) {
      attempt += 1;
      phase = "synthesizing";
    } else {
      published = { status: 502, items: [], sourceIds: [], warned: false };
      phase = "published";
    }
  }
  draft = [];
};

/** The manager has read it; the front desk carries on and later mornings can be requested. */
export const finishRequest = (): void => {
  if (phase !== "published") return;
  published = null;
  selectedMorning = 1;
  attempt = 0;
  phase = "logging";
};

// --- Safety invariants -----------------------------------------------------

const publishedRefs = (): string[] =>
  published === null
    ? []
    : [...published.items.flatMap((item) => item.refs), ...published.sourceIds];

const visibleOpenRecords = (): LogRecord[] =>
  log.filter((record) => record.shift <= selectedMorning && isOpenRecord(record));

export const noFutureLeakage = (): boolean =>
  !publishedRefs().some((id) =>
    log.some((record) => record.id === id && record.shift > selectedMorning),
  );

export const everyPublishedRefGrounded = (): boolean =>
  publishedRefs().every((id) =>
    log.some((record) => record.id === id && record.shift <= selectedMorning),
  ) && (published === null || published.items.every((item) => item.refs.length > 0));

export const noSilentSuppression = (): boolean =>
  published === null ||
  published.status !== 200 ||
  visibleOpenRecords().length === 0 ||
  published.items.length > 0;

export const openEventRecall = (): boolean => {
  if (published === null || published.status !== 200) return true;
  const cited = published.items.flatMap((item) => item.refs);
  return visibleOpenRecords().every((record) => cited.includes(record.id));
};

/** Every item carries the state its issue really has, judged over the issue's whole history. */
export const validStateTransition = (): boolean =>
  published === null ||
  published.items.every((item) =>
    ISSUES.every((issue) => {
      const history = visibleHistory(issue);
      const isCited = history.some((record) => item.refs.includes(record.id));
      return !isCited || item.state === trueState(history);
    }),
  );

export const emptyFeedRequiresWarning = (): boolean =>
  published === null ||
  published.status !== 200 ||
  log.some((record) => record.shift <= selectedMorning) ||
  published.warned;
