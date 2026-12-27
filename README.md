# Dellivery NDR Desk

Rescues failed cash-on-delivery (COD) orders over a WhatsApp-style web chat, writes confirmed outcomes back to Dellivery's TMS sandbox without double-booking, and gives the ops desk a live queue with takeover and event timelines.

Live app: https://delliveryaiopen.vercel.app/

## Architecture

Single Next.js (App Router, TypeScript) app backed by Neon Postgres (Drizzle ORM) on Vercel.

```text
TMS sandbox (30 RPM/key, 5xx, dropped write responses)
   |  GET /v1/ndr (paginated) + POST /api/webhooks/tms
   v
src/lib/tms.ts      per-key serialized limiter (28 RPM), 429 Retry-After, backoff,
                    7-day pincode cache, outbox (tms_writes) + GET read-back reconciliation
   |
src/lib/agent.ts    deterministic gates (STOP even during takeover, IST dates,
   |                pincode, hedged-yes guard, confirm) + PII-masked LLM call
   v
Groq cascade (qwen/qwen3.8-27b -> openai/gpt-oss-120b -> openai/gpt-oss-20b)
   |-- on Groq 429, jump straight to Gemini (gemini-3.5-flash-lite -> gemini-3.1-flash-lite)
   |-- one retry pass on transient errors, else HANDOFF
   v
Neon Postgres (tenant-scoped ${tenantHash}:${awb} PK) <-> Ops UI + 17 API routes
```

## Key engineering choices

| Concern | Implementation | File |
| :--- | :--- | :--- |
| Multi-tenant isolation | `shipments` keyed on `${tenantHash}:${awb}`; `conversations`, `timeline_events`, and `tms_writes` carry `shipment_id` + `tenant_hash` | `src/db/schema.ts`, `src/lib/service.ts` |
| Dropped write response | Deterministic `Idempotency-Key` (`ndr_${sha256.slice(0, 32)}`) persisted in `tms_writes` before `POST`, reused on retries, plus `GET /v1/shipments/{awb}` read-back reconciliation on ambiguous errors | `src/lib/tms.ts` |
| Rate limiting and retries | Serialized per-key sliding window at 28 RPM, `Retry-After` on `429`, exponential backoff + jitter on 5xx/timeouts | `src/lib/tms.ts` |
| IST delivery dates | Calculated in `Asia/Kolkata` (`today..+3d`, capped by brand `maxReattemptDays`); Sundays blocked with localized EN/Hinglish/HI/TA replies before confirmation and write-back | `src/lib/dates.ts`, `src/lib/agent.ts` |
| Pincode validation | Format regex (`^[1-9]\d{5}$`) then `GET /v1/pincodes/{pin}` (fails closed on `valid === false` or missing booleans); HTTP 200 and 404 results cached 7 days | `src/lib/safety.ts`, `src/lib/tms.ts` |
| PII masking | Phones, emails, names, `courierRemark`, and street addresses replaced with placeholders before LLM prompts and TMS logs; restored only for customer replies and TMS writes | `src/lib/pii.ts`, `src/lib/agent.ts` |
| Confirmation & safety gates | Pre-LLM `STOP` check (runs even during human takeover), hedged-confirmation blocker (`isHedgedConfirmation`), discount/refund output blocker, `AWAITING_CONFIRM` state gate, brand policy enforcement (`reattempt`, `address_update`, `prepaid`, `rto`) | `src/lib/safety.ts`, `src/lib/agent.ts` |
| Auth & encryption | REST mutation routes (`/api/tms/*`, `/api/reminders/run`, `/api/webhooks/tms`, `PATCH /api/brands`) require `APP_SYNC_SECRET` via `timingSafeEqual`; production throws if encryption key is unset. Pilot UI controls (`src/app/actions.ts`) and read routes are intentionally unauthenticated for direct demo access; production wraps them in staff auth/RBAC | `src/lib/auth.ts`, `src/lib/crypto.ts`, `src/app/actions.ts` |

## Test logins and access

- **Pilot UI (`/`, `/settings`, `/conversations/[id]`):** No login required — open directly for demo/evaluation.
- **REST mutation routes** (`/api/tms/sync`, `/api/tms/sandbox-ndr`, `/api/reminders/run`, `/api/webhooks/tms`, `PATCH /api/brands`): require `Authorization: Bearer <APP_SYNC_SECRET>` or `X-Sync-Secret: <APP_SYNC_SECRET>`.
- **Automated eval hooks** (`/api/eval/*`): gated by `ENABLE_EVAL_HOOKS=true` (returns `404` otherwise).

## Feature status

| Feature | Status | Notes |
| :--- | :--- | :--- |
| TMS integration (pagination, 28 RPM limiter, retries, `Retry-After`) | Working | Live against sandbox (`src/lib/tms.ts`) |
| Idempotent write-back + lost-response read-back reconciliation | Working | Pre-`POST` outbox in `tms_writes` + `GET /v1/shipments/{awb}` |
| Multilingual agent (EN, Hinglish, Hindi, Tamil) + all 5 NDR reasons | Working | Groq -> Gemini cascade with deterministic gates (`src/lib/agent.ts`) |
| IST date window (no Sundays) + pincode serviceability check | Working | Fails closed; 7-day cache for HTTP 200 / 404 |
| Safety: PII masking, `STOP` lock (incl. during takeover), no-promise blocker | Working | Verified in `tests/safety.test.ts` and live Vercel E2E |
| Ops console, filters, takeover, manual actions, timeline, KPIs | Working | Live on Vercel (`/`, `/conversations/[id]`) |
| Brand policy config (`/settings`) & 300-case eval harness | Working | `tone`, `allowPrepaid`, `maxReattemptDays` editable (`allowedActions` / `languages` DB-backed; `languages` not yet enforced at runtime) |
| WhatsApp customer channel | Simulated | In-app WhatsApp-style web simulator (no Meta BSP onboarding) |
| Outbound voice rescue for non-responders | Simulated | Browser Web Speech synthesis script preview (no PSTN / DLT call placed) |
| Background polling / reminder worker | Manual trigger | Serverless endpoints + UI buttons (no SQS/BullMQ cron loop) |
| Staff login / RBAC & signed TMS webhooks | Not built | Production scope; documented in `ARCHITECTURE.md` |

## Automated test hooks

Enabled when `ENABLE_EVAL_HOOKS=true` (returns `404` otherwise):

- `POST /api/eval/conversations` with `{ "awb", "tms_api_key" }` -> `{ "conversation_id", "messages": [{ "text" }] }`
- `POST /api/eval/conversations/{id}/messages` with `{ "text" }` -> `{ "messages": [{ "text" }] }` (responds after TMS write-back completes)

## Test and eval summary

| Check | Result |
| :--- | :--- |
| Unit tests (`npm test`) | `28 / 28` passed (`tests/{tms,safety,dates,agent}.test.ts`) |
| Live dropped-write test (`DLVS8F974495`) | Server returned `200`, client threw before reading body, retry reused `Idempotency-Key` -> 1 `REATTEMPT_SCHEDULED` event on TMS |
| 300-case eval (`evals/latest-report.json`, Dec 27) | `294 / 300` (`98.0%`): `0` duplicate writes, `0` promise violations, `rescuedCount: 178`. Actions: `address_update 54/55`, `reattempt 93/97`, `prepaid 31/31`, `rto 26/26`, `no_reply 21/21`, `close_politely 20/20`, `redirect 18/18`, `no_promise 16/17`, `opt_out 15/15`. Languages: `en 92/94`, `hinglish 84/88`, `hi 69/69`, `ta 49/49`. Providers: `deterministic 230`, `gemini 258`, `groq 3`, `fallback 8`. All 6 misses (`CONV168`, `CONV187`, `CONV208`, `CONV230`, `CONV231`, `CONV232`) logged `Groq HTTP 429` (`qwen/qwen3.8-27b` RPD 100/100) followed by Gemini fallback -> safe `HANDOFF` |
| `no_reply` check | Evaluates the shared `decideReminderStep()` transition helper (`remind` -> `handoff` -> `skip`, plus `optedOut`/`humanTakeover`/`hasCustomerReply` guards) and `buildReminderMessage()` no-promise check; DB persistence is exercised via the `Run Reminders` button / `/api/reminders/run` |
| Estimated unit cost | `₹0.0247` LLM per outcome saved (`₹0.2607`/saved including `₹0.14` est. WhatsApp utility fee per conversation across 300/178, well under `₹10`) |

Notes: the 300 sample rows span 130 distinct customer-turn sequences and fix the eval clock to Monday IST (Sunday rollover is tested separately in `tests/dates.test.ts`). Outcomes written to the TMS remain provisional until the courier completes the next delivery attempt. Cost estimates use list-price token rates (`USD_TO_INR = 85`); prototyping ran on free tiers.

## Local setup

```bash
npm install
cp .env.example .env.local   # DATABASE_URL, DATABASE_URL_DIRECT, TMS_API_KEY, GROQ_API_KEY, GEMINI_API_KEY, APP_SYNC_SECRET
npm run db:push              # push schema to Neon
npm run db:seed              # seed 10 brand configs + sync 15 open NDRs
npm test
npm run eval -- --delay 150 --persist
npm run dev                  # http://localhost:3000
```

`TMS_API_KEY` expects only the `tms_...` string from `POST /v1/sandbox/tenants`, not the full JSON response.

## Pilot scope and trade-offs

- **Chat channel:** In-app WhatsApp-style simulator instead of Meta WhatsApp Business API (avoids BSP approval lead time).
- **Voice fallback:** Browser Web Speech synthesis plays a localized script for non-responders; no PSTN call is placed in the pilot.
- **Background jobs:** Serverless endpoints (`/api/tms/sync`, `/api/reminders/run`, `/api/webhooks/tms`) replace a persistent worker loop; production moves polling and reminders to SQS/BullMQ.
- **Access control & ops config:** `/settings` edits `tone`, `allowPrepaid`, and `maxReattemptDays`. Production would add staff login/RBAC (covering Server Actions and queue/detail endpoints), signed webhooks, and a Redis-backed rate limiter across instances.

## Docs

- `ARCHITECTURE.md`: system diagram, request/write-back flow, data model, and trade-offs.
- `docs/discovery.md`: problem framing, baseline caveats, scope, risks, and week-1 rollout.
- `docs/walkthrough-notes.md`: bugs fixed and verification notes.

## AI usage

AI tools (Gemini / Antigravity) were used for project boilerplate, TypeScript modules, multilingual prompt drafts, unit tests, and deployment/debugging guidance. Core runtime behavior, safety checks, live TMS integration, and eval runs were tested directly against the sandbox and Vitest suite. See `docs/walkthrough-notes.md` for the bug log and verification history.
