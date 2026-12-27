# Architecture

Dellivery NDR Desk is a single Next.js 15 (App Router, TypeScript) application deployed on Vercel and backed by Neon Postgres (Drizzle ORM).

## System diagram

```text
  Dellivery TMS Sandbox (30 RPM/key, 5xx, dropped write responses)
     |  GET /v1/ndr (paginated)   POST /v1/shipments/{awb}/*   GET /v1/pincodes/{pin}
     |  POST /api/webhooks/tms (APP_SYNC_SECRET)
     v
+--------------------------------------------------------------------------+
| Next.js App Router (Vercel)                                              |
|                                                                          |
|  UI & Server Actions                                                     |
|   /  (OpsConsole)   /conversations/[id]   /settings   src/app/actions.ts |
|                                                                          |
|  REST API (17 routes)                                                    |
|   /api/eval/conversations{,/[id]/messages}  (ENABLE_EVAL_HOOKS=true)     |
|   /api/conversations{,/[id],/[id]/customer-message,reply,takeover,action}|
|   /api/tms/{sync,sandbox-ndr}   /api/reminders/run   /api/webhooks/tms   |
|   /api/brands   /api/metrics   /api/evals   /api/pincodes/[pincode]      |
|   /api/health                                                            |
|                                                                          |
|  Core library (src/lib/)                                                 |
|   tms.ts     per-key 28 RPM limiter, Retry-After, backoff, pincode cache,|
|              transactional outbox + GET /v1/shipments/{awb} read-back    |
|   agent.ts   STOP lock, IST dates, pincode check, hedged-yes guard,      |
|              AWAITING_CONFIRM gate, reminder transitions, copy maps      |
|   pii.ts     2-way token vault (phone/email/name/address) + log redactor |
|   safety.ts  STOP regex, pincode format, no-promise output blocker, lang |
|   llm.ts     Groq -> Gemini cascade, Retry-After, JSON/Zod validation    |
|   crypto.ts  AES-256-GCM for eval tenant keys, SHA-256 idempotency keys  |
|   auth.ts    timingSafeEqual APP_SYNC_SECRET + ENABLE_EVAL_HOOKS gate    |
+--------------------------------------------------------------------------+
     |                                            |
     v                                            v
  Neon Postgres (Drizzle ORM)              Groq -> Gemini APIs
  8 tables, 22 indexes, 4 CASCADE FKs      (PII-masked prompts only)
```

## Request and write-back flow

1. **Ingest:** NDRs enter via `POST /api/tms/sync` (polling `GET /v1/ndr`), `POST /api/webhooks/tms`, `New Test NDR`, or `POST /api/eval/conversations`. Each shipment is stored under composite key `${tenantHash}:${awb}` so tenants sharing an AWB never collide.
2. **Pre-LLM deterministic gates (`src/lib/agent.ts`):**
   - Already opted out -> suppress reply (`messages: []`).
   - `STOP` / opt-out phrase (runs even during human takeover) -> call TMS `/opt-out`, lock shipment locally. If the TMS write fails, local lock still holds while `tms_status` stays `open` and `human_takeover` flips `true` for ops retry.
   - Human takeover active -> AI stays silent (`messages: []`).
   - Simple unconditional yes in `AWAITING_CONFIRM` -> execute pending write deterministically without an LLM call.
   - Partial address fast-path -> completes address validation/confirmation without extra LLM round-trips when missing fields arrive.
3. **LLM extraction (`src/lib/llm.ts`):** History (last 8 turns), latest message, and `courier_remark` pass through `maskPii()` first. Calls Groq (`qwen/qwen3.8-27b` -> `openai/gpt-oss-120b` -> `openai/gpt-oss-20b`), jumping straight to Gemini (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite`) on `429`, with one transient retry pass and safe `HANDOFF` fallback. Output is Zod-validated and unmasked only for customer replies and TMS writes.
4. **Deterministic validation & confirmation:** Dates validated in `Asia/Kolkata` (`today..+3d`, capped by brand `maxReattemptDays`, no Sundays). Pincodes validated by regex (`^[1-9]\d{5}$`) then `GET /v1/pincodes/{pin}` (fails closed on `valid === false` or missing booleans). Hedged confirmations are blocked. Every mutating intent transitions to `AWAITING_CONFIRM` with deterministic confirmation text — LLM prose cannot alter booked details.
5. **No-promise output guard (`src/lib/safety.ts`):** Checks outgoing text sentence-by-sentence and blocks unqualified discount, refund, cashback, coupon, or free-delivery claims before sending or saving.
6. **Idempotent write-back (`src/lib/tms.ts`):** Computes `ndr_${sha256(tenantHash:awb:ndrId:action:canonicalPayload).slice(0, 32)}`, persists a `PENDING` row in `tms_writes` before `POST`, retries timeouts/5xx/`429` with the exact same `Idempotency-Key`, and runs `GET /v1/shipments/{awb}` read-back reconciliation on ambiguous failures before marking `FAILED`.
7. **Reminders:** `runReminderSweep()` calls the shared `decideReminderStep()` helper (`agent.ts`) — sends one reminder on silent `OPEN` threads, then hands off (`HANDOFF`, `outcome_action = "no_reply"`, `human_takeover = true`) on the next sweep.

## Data model (`src/db/schema.ts`)

| Table | Primary key | Unique / key indexes | Foreign keys (`ON DELETE CASCADE`) | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `shipments` | `id` (`${tenantHash}:${awb}`) | unique `(tenant_hash, awb)`; `awb`, `reason_code`, `brand`, `tms_status` | — | Tenant-isolated shipment snapshot, `tms_status`, `opted_out` lock |
| `conversations` | `id` (`conv_*`) | `shipment_id`, `awb`, `state`, `source` | `shipment_id -> shipments.id` | FSM state, `pending_action_json`, `human_takeover`, encrypted `tms_api_key_enc`, token/cost totals |
| `messages` | `id` (`msg_*`) | `(conversation_id, created_at)` | `conversation_id -> conversations.id` | Raw `text` (for ops chat) and `masked_text` (for audit view), provider |
| `timeline_events` | `id` (`evt_*`) | `(shipment_id, created_at)`, `conversation_id` | `shipment_id -> shipments.id` | Per-shipment audit log of opens, masking, checks, writes, takeovers, opt-outs |
| `tms_writes` | `id` (`tw_*`) | unique `(tenant_hash, idempotency_key)`; `shipment_id` | `shipment_id -> shipments.id` | Pre-`POST` outbox tracking `PENDING` / `SUCCEEDED` / `FAILED`, attempts, HTTP status |
| `pincode_cache` | `pincode` | PK only | — | 7-day cache of HTTP 200 and 404 pincode serviceability responses |
| `brand_configs` | `brand` | PK only | — | Per-brand `tone`, `allowed_actions`, `languages`, `allow_prepaid`, `max_reattempt_days` |
| `eval_runs` | `id` (`eval_*`) | PK only | — | Stored 300-case eval summaries rendered on `/settings` |

`tms_api_key_enc` (eval tenant keys) is encrypted with AES-256-GCM (`APP_ENCRYPTION_KEY` or `APP_SYNC_SECRET`; startup throws in production if neither is set) and excluded from client API selects. `GET /api/conversations/[id]` also omits raw `address_line1` and `tms_writes.payload_json`.

## Trade-offs

- **Single Next.js deployment vs FastAPI + separate frontend:** Avoids two free-tier cold-start paths that risk timing out automated eval hooks; keeps one language and toolchain.
- **Neon Postgres vs Render Free Postgres / Supabase Free:** Render Free Postgres expires in 30 days and Supabase Free pauses after 7 idle days; Neon scales to zero without expiring.
- **In-app chat simulator & browser TTS vs WhatsApp BSP & PSTN voice:** Avoids Meta template approval and TRAI DLT lead times during a short pilot. Browser Web Speech only demonstrates the localized script; no real phone call is placed.
- **Serverless triggers vs persistent worker:** Vercel does not host long-running loops; polling and reminders run via `/api/tms/sync`, `/api/reminders/run`, and UI buttons. Production moves these to SQS/BullMQ with a Redis-backed cross-instance rate limiter.
- **Public pilot console vs staff RBAC:** REST mutation routes enforce `APP_SYNC_SECRET` via `timingSafeEqual`, while UI Server Actions (`src/app/actions.ts`) and read routes stay unauthenticated so evaluators can use `/` and `/settings` without credentials. Production adds session auth/RBAC across all ops routes and Server Actions.
- **Rule-heavy guardrails + LLM vs pure LLM:** Keeps deterministic control over dates, pincodes, PII masking, discount blocking, confirmation echoes, and idempotency while still generalizing phrasing across EN, Hinglish, Hindi, and Tamil. Trade-off: `activeLang` favors script/cue-detected language on Latin text to prevent English->Hinglish drift, which can fall back to English on cue-less Hinglish.
