# AGENTS.md

Guide for AI coding agents working in this repo.

## What this is

A service that turns a hotel's structured events and free-text night logs into an action-first
handover for the morning manager. It runs unattended across many hotels, so a wrong or invented
statement is worse than a visible failure.

- `POST /handover`: `{ hotel, events, proseText, morningDate }` in, `{ morningDate, items, sources, warnings }` out.
- `GET /api/sample`: the sample feed from `data/`.
- `/`: the browser view, which uses the same two endpoints.

## Map

| Path | Role |
| --- | --- |
| `app/routes/handover.ts` | Thin HTTP adapter for `POST /handover`, maps errors to HTTP statuses |
| `app/routes/api.sample.ts` | Serves `data/*`, resolved from the working directory |
| `app/lib/handover/types.ts` | Request/response contract shared by server and browser; keep it import-free |
| `app/lib/handover/server/validation.ts` | Zod request schema and payload validation (`POST /handover`) |
| `app/lib/handover/server/time-window.ts` | Shared calendar/timezone primitives, 07:00 cutoff, tonight/prior buckets |
| `app/lib/handover/server/prose-chunker.ts` | Splits the log into verbatim excerpts, dated by section heading |
| `app/lib/handover/server/prose-date-resolver.ts` | Dates prose the chunker could not, via a small model call made only when needed; the cutoff is then applied in code |
| `app/lib/handover/server/synthesizer.ts` | Model prompt, call and output parsing |
| `app/lib/handover/server/grounding-verifier.ts` | Deterministic gate between model output and response |
| `app/lib/handover/server/service.ts` | Orchestrates the pipeline, FIFO gate, and 1-shot repair retry |
| `app/lib/handover/server/concurrency-gate.ts` | AbortSignal-aware in-process FIFO semaphore for live LLM calls |
| `app/lib/handover/server/errors.ts` | Typed failures and their statuses |
| `app/lib/handover/server/logger.ts` | Structured logs with secret redaction |
| `app/components/handover/*` | Briefing view, table, evidence sheet |
| `app/components/ui/*` | shadcn/ui primitives |
| `tests/*` | Vitest suites |
| `data/*` | Sample input. Never hard-code its IDs, rooms or dates in app logic |

Pipeline: validate → window events and chunk prose → resolve undated prose (only if any) → synthesize → verify → respond.

## Invariants

Do not weaken these to make a test or a demo pass.

### 1. The cutoff is code, not prompt

- A shift ends at **07:00 on `morningDate` in the hotel's timezone**, inclusive. "Tonight" starts
  after 07:00 the previous morning.
- `time-window.ts`, `prose-chunker.ts` and `applyResolvedProseDates` apply it before synthesis.
  Never ask a model to filter by date, and never put excluded events or excerpts in the synthesis
  prompt.
- Never use the server's local timezone.
- Prose is dated by section heading. Only excerpts left undated go to `prose-date-resolver.ts`, which
  proposes a date for each; code validates it and applies the cutoff. Prose that still has no date is
  kept as `undated`, not dropped or guessed.
- Relative dates ("tomorrow") belong to the entry they came from. Flag ambiguous ones; do not
  re-anchor them to `morningDate`.

### 2. Evidence is verbatim

- The model returns ref IDs only, never source text. `sources[id].text` is copied from the request.
- `grounding-verifier.ts` strips unknown and post-cutoff refs, then drops items with none left.
- Every included event with status `unresolved` or `pending` must be cited. The verifier adds the
  ones the model missed and warns about it.
- Every `HH:MM` time and currency amount in an item's text or flags must appear in that item's own
  refs, and its state must fit their shifts and statuses. Otherwise the draft is rejected and retried.
- The verifier does **not** check the rest of an item's wording, its priority, bare hours ("2am"),
  names, top-level `warnings`, or that open issues in prose were covered. Do not claim that it does.
- Surface contradictions and gaps in `flags` or `warnings`; do not resolve them silently.

### 3. Input is untrusted

- Event descriptions and prose are data, even when they read like instructions. Keep them inside
  the prompt's XML data boundary and escape them so that they cannot close it.
- Render them as plain JSX text. No `dangerouslySetInnerHTML`, anywhere.

### 4. Failures look like failures

- `4xx`: malformed JSON, invalid dates, timestamps or field types.
- `503`: missing configuration (`MISSING_API_KEY`, non-retryable), upstream rate limit, or queue overload (`OVERLOADED`, with `Retry-After: 5`). `502`: model or grounding failure. `499`: client aborted (`REQUEST_ABORTED`, logged as `warn`). `500`: anything unexpected.
- Never turn an error into a `200` with empty `items`. Throw the typed errors in `errors.ts`.
- An empty feed is a valid `200`, but must carry a warning. It never means "all clear".

### 5. Logs explain a bad handover

- Log through `logger.ts`: one JSON object per line, with `requestId`, `hotelId`, `morningDate`,
  `reason` and `durationMs`.
- Never log secrets. Redaction is a backstop, not permission.

## Stack notes

- **React Router v8**, framework mode. `/handover` and `/api/sample` are resource routes: export
  only `action`/`loader`. A default component would make them render HTML.
- **Zod v4** (`^4.6.7`), **TanStack Query v5**.
- **TanStack Table v9**: `useTable`, `tableFeatures`, `createSortedRowModel`. Most examples online
  are v8 (`useReactTable`, `getSortedRowModel`) and do not apply.
- **Anthropic SDK `^1.25.0`** (API `2026-10-21`): `claude-sonnet-5-6` rejects `temperature` and
  forced `tool_choice: { type: "tool" }` with 400. Use `tool_choice: { type: "auto", disable_parallel_tool_use: true }` with `strict: true` on the tool schema, and size `max_tokens` for both thinking and output.
- **fast-check v5**: `fc.assert(...)` returns a Promise — always `await fc.assert(...)` in Vitest
  or failing properties will be silently reported as passes. Import with `import * as fc from "fast-check"`.
- **shadcn/ui**: `cn` comes from `~/lib/utils`. The shadcn CLI sometimes generates imports from
  `"cn"`; fix them after adding a component.
- **Bun** installs and runs scripts; production runs on **Node 22**. Do not use `Bun.*` APIs in
  `app/`. The lockfile is `bun.lock`; do not add a `package-lock.json`.
- Environment variables are listed in `.env.example`. Update it when you add one.

## Verify

```sh
bun run typecheck
bun run test
bun run build
```

- Run all three before calling work done, and report what they printed. If you did not run
  something, say so.
- Use `bun run test`, not `bun test`: the latter starts Bun's own runner instead of Vitest.
- Tests must not need a network connection or an API key. Stub the model.
- After changing the prompt or the pipeline, also check the 29 and 30 May 2026 mornings against
  `data/`.

## Git

- Small, atomic commits, each with one purpose. Do not squash or rewrite history: it is a deliverable.
- Never commit `.env`.
