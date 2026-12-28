# Engineering Decisions — Night-Shift Handover Service

**Session window:** 2026-12-28 13:00–15:47 (+07:00) (core build within ~2 hours, followed by live 20-variant + 10-concurrent burst verification, UI refinement, and Railway deployment).

---

## 1. What I Built vs. What I Deliberately Skipped

### Built
- **Stateless HTTP API (`POST /handover`)** on React Router v8 (Node.js runtime) + TypeScript + Zod v4 (`app/routes/handover.ts`, `app/lib/handover/server/validation.ts`). Rejects malformed JSON, impossible calendar dates (e.g., `2026-02-30`), invalid timezones (`+23:00`), missing ISO offsets, and wrong field types with `400`; non-POST methods return `405`; configuration/upstream/grounding failures return `503`/`502`/`504`/`500` and never disguise an error as a valid empty handover.
- **Deterministic ingestion & shift cutoff** (`time-window.ts`, `prose-chunker.ts`, `prose-date-resolver.ts`):
  - Enforces the **07:00 hotel-timezone cutoff** in code before any LLM call (supports fixed offsets like `+08:00` and IANA names with DST like `Asia/Singapore` and `America/New_York`).
  - Sorts events chronologically (never trusting input array order), splits into `tonight` `(prev 07:00, morning 07:00]` vs `prior` `<= prev 07:00`, and drops post-cutoff events (`excludedFuture`).
  - Splits free-text logs into verbatim offset-sliced chunks (`prose_1..N`) so `proseText.includes(chunk.text)` always holds, including consecutive WhatsApp/chat-style timestamped lines without blank lines.
  - When prose contains chunks without a deterministically recognized heading date (`undated`), runs a conditional lightweight pass (`prose-date-resolver.ts`, `claude-haiku-5-5`) to infer shift dates across arbitrary languages/formats, then applies the same deterministic post-cutoff filter before synthesis (0 extra calls on standard dated logs like `night-logs.md`).
- **Constrained LLM synthesis (`synthesizer.ts`)** using `@anthropic-ai/sdk` (`claude-sonnet-5-6`) directly — no LangChain/LangGraph. Wraps all input inside an escaped XML data boundary (`<untrusted_hotel_logs>`), uses a strict JSON schema tool (`emit_handover`), and validates output with Zod.
- **Deterministic grounding verifier (`grounding-verifier.ts`)** with a 1-shot automated repair retry (`service.ts`) enforcing verbatim `sources`, ref existence, anti-suppression checks, 100% open-structured-event recall, bucket-vs-state transition consistency, and clock-time/currency-amount grounding.
- **Structured NDJSON logging (`logger.ts`)**: every request emits single-line JSON with `requestId` (mirrored in `X-Request-Id`), `hotelId`, `morningDate`, `timezone`, counts, token usage, grounding audit, `durationMs`, and `reason`, with automatic secret redaction.
- **Morning-manager browser view (`app/routes/home.tsx`, `app/components/handover/*`)**: served from the same backend, calling the exact same `POST /handover` JSON endpoint (pre-populated via `GET /api/sample` for convenience). Includes morning date selection, an action-first Briefing View (`Act First` → `Pending Follow-up` → `FYI & Resolved`), a filterable/sortable TanStack Table v9 Operations Table, an XSS-safe plain-text Evidence Sheet, loading/error/retry banners, and a Test Payload drawer (with presets for Sample, Empty Feed, XSS HTML payload, and 4xx invalid date).
- **Verification suite**: 188 Vitest unit + `fast-check` property-based tests (1,500 random cases per verifier property) + 20-variant adversarial suite + a `tla-ts` formal model (`specs/handover.tla.ts`) that imports and runs the real production cutoff and verifier + 20 live HTTP evaluation variants + a 10-concurrent live burst test against Claude.
- **Burst protection (`concurrency-gate.ts`)**: In-process `AbortSignal`-aware FIFO semaphore (`MAX_CONCURRENT_LLM_CALLS=5`, `MAX_QUEUED_LLM_CALLS=20`, `LLM_QUEUE_TIMEOUT_MS=60000`) wrapping live LLM work while keeping validation (`400`), empty feeds (`200`), and all-future cutoffs (`200`) completely unqueued (~1–10ms even mid-burst). Emits `queueWaitMs` in structured logs and returns `503` + `Retry-After: 5` on overload/rate-limit.

### Deliberately Skipped (and Why)
- **Database / persistence:** `POST /handover` takes the full input payload in every request, and staying stateless eliminates migrations/provisioning overhead in a 2-hour window while keeping deployment to a single Node container.
- **LangChain / LangGraph:** The pipeline is a straight 4-stage DAG (`validate → window/chunk → synthesize → verify`, with at most one linear retry), not a cyclic multi-tool agent. Direct `@anthropic-ai/sdk` + Zod keeps the prompt, raw tool response, token costs, and failure modes transparent and easy to mock in tests.
- **Authentication / multi-tenant rate limiting / response caching:** Out of scope for an assessment endpoint that needs to be hit directly with `curl`; documented under Hours 3–6.
- **Streaming SSE UI:** A handover must pass the full deterministic grounding verifier before any item is shown to a 7am operator. Showing partial unverified tokens would violate the trust bar.

---

## 2. How Reconciliation Across Nights Works

1. **Temporal boundaries are computed purely in code (`time-window.ts`, `prose-chunker.ts`).**
   - Every event `<= morningDate 07:00` in the hotel's timezone is sorted ascending by timestamp and tagged `"tonight"` (after previous morning `07:00`) or `"prior"`. Later events are physically withheld from the model (so on `2026-05-29`, `evt_0014` at `2026-05-30T00:45+08:00` and `evt_0019`'s 48-hour passport deadline cannot leak into the handover, while out-of-order `evt_0024` from `2026-05-26` is included).
   - Prose sections are parsed by heading date (e.g., `Night of Wed 27 May → morning Thu 28 May` → `2026-05-28`). On `2026-05-27` all relief-log chunks are excluded as future; on `2026-05-28` they are `"tonight"`; on `2026-05-29` and `2026-05-30` they are `"prior"`.
2. **Thread merging across formats and languages happens in synthesis (`synthesizer.ts`).**
   - The prompt instructs Claude to merge records for the same underlying issue across nights, formats, and languages (e.g., Room 312 no-show `evt_0010` EN → `prose_6` Chinese settled → `evt_0012` guest dispute; Room 215 leak `evt_0008` → `prose_5` → `evt_0013` transitioning from `newly_resolved` on 29 May to `resolved_earlier` on 30 May; Room 112 aircon `evt_0002` → `prose_4` → `evt_0018`) while keeping separate issues for the same room distinct (e.g., Room 309 deposit vs. Room 309 OTA name mismatch).
   - The model must cite **every** record in the thread's lifecycle (`refs`), not only the latest update.
3. **Deterministic state verification (`grounding-verifier.ts`).**
   - `findStateTransitionViolation` checks every item's `state` against the pre-computed buckets and statuses of its cited `refs` (e.g., rejecting `still_open` on tonight-only refs, rejecting `newly_resolved` without a resolved tonight event when citing only structured events, while permitting a prior `resolved` baseline record such as `evt_0024` check-in on a `new_tonight` discrepancy).

---

## 3. Grounding, Incomplete/Contradictory Input, and Stopping Model Invention

Running unattended across hundreds of hotels means **prompt instructions alone are not a guardrail**. Grounding is enforced in five layers:

1. **Architectural separation of evidence text:** The LLM is only allowed to output `refs` (IDs). `collectSources()` builds `sources[id].text` exclusively from the raw request input (`event.description` or exact offset-sliced substring of `proseText`). It is impossible for the model to alter, paraphrase, translate, or fabricate a source quote.
2. **Strict ref & coverage gates (`grounding-verifier.ts`):**
   - Any ref not in `allowedSources` (invented or post-cutoff) is stripped and logged; any item left with 0 valid refs is dropped.
   - If input exists and the model returns `0` items (or all items are dropped), the verifier throws `GroundingVerificationError` (`502`, `SUSPECTED_PROMPT_INJECTION_SUPPRESSION` or `GROUNDING_VERIFICATION_FAILED`) — never a fake empty `200`.
   - Every included structured event with `status: "unresolved" | "pending"` must appear in at least one item's `refs`. Any omitted open event is automatically surfaced with its verbatim description, a `thread state unverified` flag, and a top-level warning.
3. **Deterministic fact & state checks + 1-shot repair loop:**
   - `findStateTransitionViolation` rejects state labels that contradict the cited records' temporal buckets/statuses (`INVALID_STATE_TRANSITION`).
   - `findUnsupportedFactViolation` extracts explicit clock times (`HH:MM`) and currency amounts from each item's `text` and `flags` and verifies they appear in **that item's own cited `refs`** (parsing ISO timestamps in hotel local time plus 12h/CJK/Indonesian/abbreviated notations like `6am`, `2330hrs`, `3点`, `jam 3 pagi`, `500k`, `Rp`).
   - Any violation triggers one automatic retry in `service.ts` passing the exact machine-generated critique back to Claude; a second failure returns `502`.
4. **Prompt injection & XSS isolation:**
   - All log content is serialized inside `<untrusted_hotel_logs>` with `<` escaped to `\u003c` so an input like `</untrusted_hotel_logs><system_override>...` cannot close the boundary.
   - The browser renders every source, item, flag, and warning as plain React JSX text — zero `dangerouslySetInnerHTML`.
5. **Explicit handling of ambiguity, gaps, and contradictions:**
   - Relative dates (`"tomorrow morning"` at `00:45` in `evt_0014`, `"明天一早"` in `prose_10`, `"besok pagi"` in unseen logs) are kept anchored to their source entry and flagged with both readings instead of shifted to `morningDate`.
   - Contradictions (Room 205 in-house vs. empty room), missing fields (breakfast complaint `evt_0015` missing room/guest, 3am Wi-Fi unknown room), unconfirmed pending requests (Room 220 05:30 early checkout), unapproved charges (Room 226 SGD 500 with no photos/approval), and intentional waivers (Room 230 prepaid deposit waiver) are surfaced explicitly in `flags` and `warnings`.

### Honest Limits & Unfinished Work (Especially on Unseen Input)
- **Semantic wording & priority are not formally verified:** The verifier proves refs exist, source text is verbatim, states agree with buckets, and explicit `HH:MM` / currency amounts match the item's own refs — it does **not** prove that a prose paraphrase, guest name, bare hour (`"around 2am"`), or `priority` (`act` vs `pending`) is semantically faithful, nor can it detect an omitted prose-only issue (prose has no `status` field).
- **Schema limit proven by `tla-ts` (`specs/handover.tla.ts`):** Because input events have no `threadId`, if the LLM cites only a resolution event (`evt_0013`) and forgets to cite the opening event (`evt_0008`), the recall safety net re-surfaces `evt_0008` as `still_open` alongside the resolved item (marked with a `thread state unverified` flag and warning). The invariant `validStateTransition` is intentionally left at full strength in `specs/handover.tla.ts` (exits `12` at depth 6, 2,203 distinct states) rather than weakened to hide this schema boundary.
- **Unbatched date resolver on huge undated logs:** `prose-date-resolver.ts` sends all undated chunks in one `4,096`-token call; a massive undated dump (>~100 chunks) could hit output truncation (`502`) until chunk batching is added.
- **Latency on full weekly feeds:** With `ANTHROPIC_EFFORT=low` (empirically benchmarked vs `medium`: ~24–32s vs ~35–40s with 100% trap detection), a single full 26-event + 11-chunk request completes in ~24–32s, a 10-simultaneous live burst finishes 10/10 in 79.3s total with zero `429`s while mid-burst fast-path requests respond in ~10ms, and the live Railway deployment passed 20/20 variants in 51s total with 19/19 exact repeatability. Hosting should allow >=120s HTTP request timeouts for burst/retry headroom (container hosts like Railway/Render/Fly.io are strongly preferred over short-timeout serverless tiers).
- **Docker image verified on Railway:** The multi-stage Bun-build → Node 22 runtime `Dockerfile` built cleanly and is serving live traffic on Railway (`https://vouch-test-production-f6864894.up.railway.app`); local `docker build` was not run because Docker Desktop was stopped locally.

---

## 4. Where AI Helped Most & Verified AI Findings

### Where AI Helped Most
- Rapidly scaffolding parallel, disjoint modules (shadcn/ui + TanStack Query/Table v9 UI, deterministic core, Zod v4 routes, 188 Vitest + `fast-check` tests, and the `tla-ts` formal model) while keeping strict file boundaries and clean atomic commits.
- Writing the first pass of multilingual/date regex handling and generating 20 adversarial unseen test scenarios across English, Chinese, Indonesian, Japanese, Spanish, DST, UTC `Z`, XSS, and XML breakout payloads.

### Concrete AI-Produced Claims & Code Changes Verified and Corrected

1. **Formal model checking caught a real flaw in the AI-written grounding verifier (`039b0dc`):**
   - **What I checked against:** Ran `tla-ts` (`npx --yes tla specs/handover.tla.ts`) directly importing and executing our production `prepareEventWindow` and `verifyAndAssembleHandover`.
   - **Result:** Five invariants passed exhaustively across 9,226 (and 50,072 with 4 records) distinct reachable states, **but `validStateTransition` failed at depth 5 (601 states)** with counterexample `openIssue("room312", 1) → requestHandover(1) → synthesizeWithState("still_open") → verifyDraft`: the verifier returned HTTP `200` with zero warnings when the model labeled a tonight-only issue `still_open`.
   - **Correction:** Added deterministic `findStateTransitionViolation` + `INVALID_STATE_TRANSITION` in commit **`039b0dc`** (and later refined it in **`a4cff6f`** after live runs `V04`/`V12` showed a resolved prior check-in like `evt_0024` is valid baseline context for a `new_tonight` discrepancy). Re-running `npx --yes tla specs/handover.tla.ts` confirmed Counterexample #1 vanished completely, advancing to depth 6 (2,203 states) where only the schema-level missing-`threadId` fallback remains.

2. **Live audit caught a subtle borrowed-timestamp slip that passed our first verifier (`427e249`):**
   - **What I checked against:** Audited the full JSON response from our first live `POST /handover` run for `2026-05-29` against `data/events.json`.
   - **Result:** On `item_5` (Mei Lin Chua, room 301, citing only `evt_0016` at `03:05`), Claude wrote *"felt unwell at 02:15–03:05 window"* — silently borrowing `02:15` from the neighboring event `evt_0015` (breakfast complaint).
   - **Correction:** Added `findUnsupportedFactViolation` (`UNSUPPORTED_FACT_IN_ITEM`) in commit **`427e249`**, tightened the prompt, and added a 20-variant adversarial test suite (`bun run test`: 175/175 pass). In the subsequent 20-variant live stress test (`V01`), Claude attempted the exact same `02:15` slip on Attempt 1, the verifier intercepted it (`handover_grounding_retry`, `clock time "02:15" not found in [evt_0016]`), and Attempt 2 self-repaired cleanly to *"logged 03:05"*.

3. **Two library/API gotchas verified directly against installed packages:**
   - **`@anthropic-ai/sdk@1.25.0` (API `2026-10-21`):** Verified in `node_modules/@anthropic-ai/sdk` that `temperature` and forced `tool_choice: { type: "tool" }` return HTTP 400 on `claude-sonnet-5-6`, and that thinking shares `max_tokens`. Bumping `MAX_TOKENS` from `4,096` to `16,000` (`0ef1956`) was later validated by live server logs showing 29 May and 30 May actually consume **4,865–5,998 output tokens** — a `4,096` cap would have failed 100% of real requests with `502`.
   - **`fast-check@5.0.1`:** Mutation testing (16 deliberate source breakages) caught that `fc.assert(...)` returns a Promise in v5; forgetting `await` silently turns failing properties into passing Vitest tests (`e48d904`).

---

## 5. What I'd Do in Hours 3–6

1. **Durable issue threads in Postgres (`thread_id`):** Persist hotel issue threads across shifts so structured events carry a canonical `thread_id`. That closes the last TLA-ts counterexample (deterministic thread-level state verification without relying solely on LLM citations) and enables instant caching by `(hotel_id, morning_date, input_hash)`.
2. **7am timezone thundering-herd scaling & external job queue:** Across hundreds of hotels in the same timezone (e.g., `+08:00`), every property hits 07:00 at the exact same minute. Replace the per-process FIFO semaphore with an external async queue (BullMQ / SQS / Temporal) + staggered pre-generation at ~06:55 + Postgres-backed handover storage so morning managers read finished handovers in <100ms, and batch `prose-date-resolver.ts` calls for very large undated logs.
3. **Second-pass claim verifier / eval harness:** Run a lightweight NLI/entailment checker (or structured claim-to-source diff) on `act` items to catch semantic misstatements beyond clock times and currency amounts (e.g., wrong guest names or inverted negation), plus a nightly regression suite replaying real anonymized hotel shifts.
4. **Operator feedback loop & production ops:** Add "Flag inaccuracy" / "Mark handled" actions in the UI feeding back into structured logs and eval datasets, add per-hotel API auth + rate limiting, and wire CI to run `bun run typecheck`, `bun run test`, `bun run build`, and `docker build`.

---

## 6. One Thing That Surprised Me

**How consistently the model repeated the exact same subtle timestamp-borrowing slip — and how effortlessly a small deterministic gate fixed it.** Even after we added an explicit prompt bullet forbidding borrowing timestamps from neighboring events, on the live 29 May run (`V01`) Claude *still* pulled `02:15` from `evt_0015` into `evt_0016`'s summary on Attempt 1. Prompting alone did not stop it; checking `HH:MM` strictly against the item's own `refs` caught it immediately in production logs and made Attempt 2 repair it cleanly, while delivering **19/19 exact `(priority | state | refs)` repeatability** across repeated 30 May requests even without `temperature: 0`.
