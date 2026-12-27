# Dellivery NDR Desk

Rescues failed cash-on-delivery (COD) orders over a WhatsApp-style web chat, writes confirmed outcomes back to Dellivery's TMS sandbox without double-booking, and gives the ops desk a live queue with takeover and event timelines.

Live app: https://delliveryaiopen.vercel.app/

## Architecture

Single Next.js (App Router, TypeScript) app backed by Neon Postgres (Drizzle ORM) on Vercel.

```text
TMS sandbox (30 RPM/key, 5xx, dropped write responses)
   |  GET /v1/ndr (paginated) + POST /api/webhooks/tms
   v
src/lib/tms.ts      per-key limiter (28 RPM), 429 Retry-After, backoff,
                    7-day pincode cache, outbox (tms_writes) + GET read-back reconciliation
   |
src/lib/agent.ts    deterministic gates (STOP even during takeover, IST dates,
   |                pincode, hedged-yes guard, confirm) + PII-masked LLM call
   v
Groq cascade (qwen/qwen3.8-27b -> openai/gpt-oss-120b -> openai/gpt-oss-20b)
   |-- on Groq 429, jump straight to Gemini (gemini-3.5-flash-lite -> gemini-3.1-flash-lite)
   |-- one 900ms retry pass on transient errors, else HANDOFF
   v
Neon Postgres (tenant-scoped ${tenantHash}:${awb} PK) <-> Ops UI + 17 API routes
```

## Key engineering choices

| Concern | Implementation | File |
| :--- | :--- | :--- |
| Multi-tenant isolation | `shipments` keyed on `${tenantHash}:${awb}`; `conversations`, `timeline_events`, and `tms_writes` carry `shipment_id` + `tenant_hash` | `src/db/schema.ts`, `src/lib/service.ts` |
| Dropped write response | Deterministic `Idempotency-Key` (`ndr_${sha256.slice(0, 32)}`) persisted in `tms_writes` before `POST`, reused on retries, plus `GET /v1/shipments/{awb}` read-back reconciliation on ambiguous errors | `src/lib/tms.ts` |
| Rate limiting and retries | Sliding-window limiter keyed by `sha256(api_key)` at 28 RPM, `Retry-After` on `429`, exponential backoff + jitter on 5xx/timeouts | `src/lib/tms.ts` |
| IST delivery dates | Calculated in `Asia/Kolkata` (`today..+3d`); Sundays blocked with localized EN/Hinglish/HI/TA replies before confirmation and write-back | `src/lib/dates.ts`, `src/lib/agent.ts` |
| Pincode validation | Format regex (`^[1-9]\d{5}$`) then `GET /v1/pincodes/{pin}` (fails closed on `valid === false` or missing booleans), cached 7 days | `src/lib/safety.ts`, `src/lib/tms.ts` |
| PII masking | Phones, emails, names, and street addresses replaced with placeholders before LLM prompts and TMS logs; restored only for customer replies and TMS writes | `src/lib/pii.ts` |
| Confirmation & safety gates | Pre-LLM `STOP` check (runs even during human takeover), hedged-confirmation blocker (`isHedgedConfirmation`), discount/refund output blocker, brand policy enforcement (`reattempt`, `address_update`, `prepaid`, `rto`) | `src/lib/safety.ts`, `src/lib/agent.ts` |
| Sync route auth & crypto | UI buttons call Next.js Server Actions (`src/app/actions.ts`); external `/api/tms/*` and `/api/reminders/run` require `APP_SYNC_SECRET` via `timingSafeEqual`; production throws if encryption key is unset | `src/lib/auth.ts`, `src/lib/crypto.ts` |

## Automated test hooks

Enabled when `ENABLE_EVAL_HOOKS=true` (returns `404` otherwise):

- `POST /api/eval/conversations` with `{ "awb", "tms_api_key" }` -> `{ "conversation_id", "messages": [{ "text" }] }`
- `POST /api/eval/conversations/{id}/messages` with `{ "text" }` -> `{ "messages": [{ "text" }] }` (responds after TMS write-back completes)

## Test and eval summary

| Check | Result |
| :--- | :--- |
| Unit tests (`npm test`) | `25 / 25` passed (`tests/{tms,safety,dates,agent}.test.ts`) |
| Live dropped-write test (`DLVS8F974495`) | Server returned `200`, client threw before reading body, retry reused `Idempotency-Key` -> 1 `REATTEMPT_SCHEDULED` event on TMS |
| 300-case eval (`evals/latest-report.json`, Dec 27) | `299 / 300` (`99.67%`): `0` duplicate writes, `0` promise violations, `21/21` `no_reply` 2-step lifecycle checked. EN `94/94`, HI `69/69`, TA `48/49`, Hinglish `88/88`. Providers: `deterministic 234`, `groq 80`, `gemini 183`, `fallback 2`. Only miss (`CONV038`) logged `Groq HTTP 429` OTPM limit -> `HANDOFF` |
| Unseen paraphrase check (12 novel cases) | `12 / 12` passed after adding `isHedgedConfirmation` and literal IST `day_offset` prompt rule (first run was `7/12`) |
| Estimated unit cost | `₹0.0353` LLM per outcome saved (`₹0.2661`/saved including `₹0.14` est. WhatsApp utility fee per conversation across 300/182, well under `₹10`) |

Notes: the 300 sample rows span 130 distinct customer-turn sequences and fix the eval clock to Monday IST (Sunday rollover is tested separately in `tests/dates.test.ts` and the unseen check). Outcomes written to the TMS remain provisional until the courier completes the next delivery attempt. Cost estimates use list-price token rates (`USD_TO_INR = 85`); prototyping ran on free tiers.

## Local setup

```bash
npm install
cp .env.example .env.local   # DATABASE_URL, DATABASE_URL_DIRECT, TMS_API_KEY, GROQ_API_KEY, GEMINI_API_KEY, APP_SYNC_SECRET
npm run db:push              # push schema to Neon
npm run db:seed              # seed 10 brand configs + sync 15 open NDRs
npm test
npm run eval -- --delay 400 --persist
npm run dev                  # http://localhost:3000
```

`TMS_API_KEY` expects only the `tms_...` string from `POST /v1/sandbox/tenants`, not the full JSON response.

## Pilot scope and trade-offs

- **Chat channel:** In-app WhatsApp-style simulator instead of Meta WhatsApp Business API (avoids BSP approval lead time).
- **Voice fallback:** Browser Web Speech synthesis plays a localized script for non-responders; no PSTN call is placed in the pilot.
- **Background jobs:** Serverless endpoints (`/api/tms/sync`, `/api/reminders/run`, `/api/webhooks/tms`) replace a persistent worker loop; production moves polling and reminders to SQS/BullMQ.
- **Production hardening:** `/settings` edits `tone`, `allowPrepaid`, and `maxReattemptDays`. Production would add staff RBAC, signed webhooks, and a Redis-backed rate limiter across instances.

## Docs

- `docs/discovery.md`: problem framing, baseline caveats, scope, risks, and week-1 rollout.
- `docs/walkthrough-notes.md`: trade-offs, bugs fixed, and verification notes.

## AI usage

AI tools (Gemini / Antigravity) were used for project boilerplate, TypeScript modules, multilingual prompt drafts, unit tests, and deployment/debugging guidance. Core runtime behavior, safety checks, live TMS integration, and eval runs were tested directly against the sandbox and Vitest suite. See `docs/walkthrough-notes.md` for the bug log and verification history.
