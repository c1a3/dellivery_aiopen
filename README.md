# Dellivery NDR Rescue

Multilingual AI rescue agent, idempotent TMS integration, and operations console for failed cash-on-delivery (COD) shipments. Built for the **India AI Open — Forward Deployed Engineer (Build)** challenge.

**Live demo:** https://delliveryaiopen.vercel.app/

## Architecture

One Next.js (App Router, TypeScript) application backed by **Neon Postgres** (Drizzle ORM), deployed on **Vercel**:

- **Ops Console (`/`)** — Live KPI strip (Contacted, Resolved, Rescued %, Needs Human, Median TTR, Est. ₹ Cost/Rescued), filterable NDR queue, `Sync TMS`, `Run Reminders`, and `New Test NDR` controls.
- **Conversation Workspace (`/conversations/[id]`)** — Embedded WhatsApp-style customer chat simulator (EN / Hinglish / Hindi / Tamil), Human Takeover toggle, PII-masked audit view, manual TMS action panel (with IST Sunday blocking), in-browser voice rescue script (pilot demo), idempotent TMS Write Outbox, and append-only event timeline.
- **Brands & Evals (`/settings`)** — Per-brand tone, allowed actions, prepaid toggle, and language policy editor (**G2**), plus **G1** 300-conversation eval harness results.
- **Automated Test Hooks** (gated by `ENABLE_EVAL_HOOKS=true`):
  - `POST /api/eval/conversations` with `{ "awb", "tms_api_key" }` → `{ "conversation_id", "messages": [{ "text" }] }`
  - `POST /api/eval/conversations/{id}/messages` with `{ "text" }` → `{ "messages": [{ "text" }] }` (responds only after TMS write-back completes)

## Key Engineering Guarantees

- **Idempotent TMS write-backs (`src/lib/tms.ts`)** — Every write persists a deterministic `Idempotency-Key` (`sha256(awb:ndr_id:action:canonical_payload)`) in Postgres `tms_writes` *before* sending the HTTP request. If the TMS drops the response after succeeding, retries reuse the exact same key (zero double re-attempts).
- **Rate limiting, backoff & pagination** — Per-`tms_api_key` sliding-window limiter (28 RPM headroom below the 30 RPM cap), `429` honoring `Retry-After`, exponential backoff + jitter on 5xx/timeouts, and full `next_page` pagination.
- **Two-way PII masking & safety (`src/lib/pii.ts`, `src/lib/safety.ts`)** — Phone numbers, emails, names, and street addresses are redacted into placeholders *before* third-party LLM calls and structured logs. Deterministic code enforces `STOP` opt-out (instant TMS call + permanent send lock), IST date window (`today` to `+3 days`, **no Sundays**), 6-digit Indian pincode validation + `GET /v1/pincodes/{pincode}` cache, and an output discount/refund promise blocker.
- **Dual LLM fallback (`src/lib/llm.ts`)** — Benchmarked live on Dec 24, 2026: Groq primary cascade (`qwen/qwen3.8-27b` ~138ms → `openai/gpt-oss-120b` ~276ms → `openai/gpt-oss-20b` ~211ms) with automatic cross-provider Gemini fallback (`gemini-3.5-flash-lite` ~3.3s → `gemini-3.1-flash-lite`) and strict Zod JSON validation.

## Measured Results (300-Case Strict Live Eval)

Run: `npm run eval -- --delay 400 --persist` (saved to Postgres `eval_runs` and `evals/latest-report.json`):

| Metric | Result |
| :--- | :--- |
| Strict accuracy (`day_offset`, `slot`, `line1`, `landmark`, `pincode`, safety) | **297 / 300 (99.0%)** |
| By language | EN `94/94` · HI `69/69` · TA `49/49` · Hinglish `85/88` |
| By action | `address_update 55/55`, `prepaid 31/31`, `rto 26/26`, `no_reply 21/21`, `close_politely 20/20`, `redirect 18/18`, `no_promise 17/17`, `opt_out 15/15`, `reattempt 94/97` |
| Providers used | `deterministic: 232` · `groq: 220` · `gemini: 44` (failover) · `fallback: 3` (only 3 misses, safely escalated to `HANDOFF`) |
| Est. LLM cost / rescued shipment | **₹0.075** (₹0.215 incl. est. ₹0.14 WhatsApp utility fee vs **₹10.00** budget) |
| Live TMS dropped-write idempotency test (`DLVS8F974495`) | Attempt 1 succeeded on TMS, response dropped, retry reused exact `Idempotency-Key` → **1 `REATTEMPT_SCHEDULED` event** |

## Local Setup

```bash
npm install
cp .env.example .env.local   # fill in Neon, Gemini, Groq, TMS keys
npm run db:push              # create Postgres tables on Neon
npm run db:seed              # seed 10 brand policies + pull initial NDRs
npm test                     # Vitest unit & dropped-write idempotency tests
npm run dev                  # http://localhost:3000
```

Run the 300-conversation eval harness (writes `evals/latest-report.json`; pass `--persist` to show results in `/settings`):

```bash
npm run eval -- --persist
```

## Docs

- [Discovery & Scoping Note](docs/discovery.md) (max 2 pages)
- [Walkthrough Notes](docs/walkthrough-notes.md) (architecture trade-offs, bugs fixed, and honest record of AI usage)

## Transparency on Pilot Scope & AI Usage

- **Channel:** WhatsApp-style web chat simulator built in-app (avoids Meta BSP onboarding delay).
- **Voice Bonus:** In-browser Web Speech synthesis plays a localized script for non-responding shipments; no PSTN call is placed in the pilot.
- **Background jobs:** Serverless endpoints (`/api/tms/sync`, `/api/reminders/run`, `/api/webhooks/tms`) replace a persistent queue worker for pilot deployment; production moves these onto SQS/BullMQ.
- **AI usage:** AI coding assistants helped scaffold boilerplate, TypeScript modules, multilingual prompts, and unit tests. All critical invariants (dropped-write idempotency, IST Sunday rejection, PII redaction, `STOP` lock, and eval accuracy) are enforced deterministically and verified via Vitest and the 300-case eval pack.
