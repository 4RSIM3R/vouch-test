# Night-Shift Handover Service

Action-first morning handover generator for hotel front-desk operations, built for the Vouch Full Stack Engineer assessment.

- **Live Browser UI:** https://vouch-test-production-f6864894.up.railway.app/
- **Live API Endpoint:** `POST https://vouch-test-production-f6864894.up.railway.app/handover`
- **Repository:** https://github.com/4RSIM3R/vouch-test

Turns a hotel's structured front-desk events (`events.json`) and messy, potentially multilingual relief-staff prose logs (`night-logs.md`) into a grounded morning handover with verbatim source evidence behind every statement.

## Architecture

Linear 4-stage pipeline (`POST /handover`) with deterministic guardrails on both sides of the LLM:

1. **Validate (`app/lib/handover/server/validation.ts`)** — Strict Zod v4 validation (`400` on malformed JSON, invalid calendar dates like `2026-02-30`, invalid timezones, missing ISO offsets, or wrong field types; `405` on non-POST).
2. **Window & Chunk (`time-window.ts`, `prose-chunker.ts`, `prose-date-resolver.ts`)** — Enforces the **07:00 hotel-timezone shift cutoff** in code (fixed UTC offsets and IANA timezones with DST), sorts events chronologically, excludes post-cutoff entries before synthesis, and slices prose into 100% verbatim excerpts (`prose_1..N`). Undated/non-standard multilingual prose runs through a conditional lightweight date resolver (`claude-haiku-5-5`) before applying the same deterministic cutoff.
3. **Synthesize (`synthesizer.ts`)** — Single structured Anthropic SDK call (`claude-sonnet-5-6`, strict JSON tool schema `emit_handover`) with escaped `<untrusted_hotel_logs>` isolation against prompt injection and XML breakout.
4. **Verify & Log (`grounding-verifier.ts`, `service.ts`, `logger.ts`)** — Strips unknown/future refs, populates `sources[id].text` strictly verbatim from raw input, rejects prompt-injection suppression (`502`), rejects bucket-vs-state contradictions (`INVALID_STATE_TRANSITION`) and unsupported clock times/currency amounts (`UNSUPPORTED_FACT_IN_ITEM`) with a 1-shot automated repair retry, auto-surfaces any omitted open structured event, and emits single-line structured JSON logs (`requestId`, `hotelId`, `morningDate`, `reason`, tokens, latency).

The browser UI (`/`) uses the exact same `POST /handover` endpoint (pre-loaded from `GET /api/sample`) and renders all source text as plain React JSX (XSS-safe).

## Local Setup

Requires **Node.js >= 22.22** (production runtime) and **Bun >= 1.4** (package manager & scripts).

```bash
cp .env.example .env
# Add your ANTHROPIC_API_KEY to .env

bun install
bun run dev        # http://localhost:5173
```

Production build & run:

```bash
bun run build
bun --env-file=.env run start   # http://localhost:3000
```

## Verification & Formal Checks

```bash
bun run typecheck                     # react-router typegen && tsc
bun run test                          # 188 Vitest unit + fast-check property + 20 adversarial + concurrency gate tests
bun run build                         # client + SSR production bundle
npx --yes tla specs/handover.tla.ts   # TLA-ts formal model over real cutoff & verifier code
```

## API Usage (`POST /handover`)

### Generate a handover from the sample data (works from any directory)

```bash
curl -sS https://vouch-test-production-f6864894.up.railway.app/api/sample \
  | node -e 'const s = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({ hotel: s.hotel, events: s.events, proseText: s.proseText, morningDate: "2026-05-30" }));' \
  | curl -sS -X POST https://vouch-test-production-f6864894.up.railway.app/handover \
      -H "Content-Type: application/json" \
      --data-binary @- | jq .
```

Or using local files from inside this repository:

```bash
curl -sS -X POST https://vouch-test-production-f6864894.up.railway.app/handover \
  -H "Content-Type: application/json" \
  -d "$(node -e '
    const fs = require("fs");
    const sample = JSON.parse(fs.readFileSync("data/events.json", "utf8"));
    const proseText = fs.readFileSync("data/night-logs.md", "utf8");
    process.stdout.write(JSON.stringify({
      hotel: sample.hotel,
      events: sample.events,
      proseText,
      morningDate: "2026-05-30"
    }));
  ')" | jq .
```

### Empty-feed warning check

```bash
curl -sS -X POST https://vouch-test-production-f6864894.up.railway.app/handover \
  -H "Content-Type: application/json" \
  -d '{
    "hotel": { "id": "lumen-sg", "name": "Lumen Boutique Hotel", "timezone": "+08:00" },
    "events": [],
    "proseText": "",
    "morningDate": "2026-05-30"
  }' | jq .
```

## Deployment (Docker / Node 22)

The multi-stage [Dockerfile](./Dockerfile) builds with Bun and runs the production server as non-root `USER node` on `node:22-alpine` with `/app/data` bundled.

```bash
docker build -t vouch-handover .
docker run --env-file .env -p 3000:3000 vouch-handover
```

> **Hosting note:** Full weekly handovers take ~24–32s on `claude-sonnet-5-6` (`ANTHROPIC_EFFORT=low`), and live LLM calls are bounded by an in-process FIFO concurrency gate (`MAX_CONCURRENT_LLM_CALLS=5`). Deploy on a container host with >=120s HTTP timeouts (e.g., Railway, Render, Fly.io) rather than a 10–30s serverless tier.

## Key Docs

- [DECISIONS.md](./DECISIONS.md) — Tradeoffs, reconciliation, grounding architecture, verified AI findings, and limits.
- [AGENTS.md](./AGENTS.md) / [CLAUDE.md](./CLAUDE.md) — Repo invariants, stack notes, and verification rules for coding agents.
- [specs/handover.tla.ts](./specs/handover.tla.ts) — Formal TLA-ts model checking cutoff, grounding, recall, and state invariants.
