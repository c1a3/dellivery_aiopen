# Walkthrough Notes

Trade-offs, bugs fixed, and verification notes.

## Architecture decisions

- **Single Next.js (App Router, TypeScript) app over FastAPI + separate frontend:** Two free-tier services introduce idle sleep delays that risk timing out automated eval hooks. One Vercel deployment uses a single language and stays live past Jan 31, 2027.
- **Neon Postgres over Render Free Postgres / Supabase Free:** Render Free Postgres expires after 30 days (~Jan 23, 2027); Supabase Free pauses after 7 days idle. Neon scales to zero without expiring.
- **Serverless polling trade-off:** Vercel functions do not host an infinite worker loop, so `/api/tms/sync` and `/api/reminders/run` run on HTTP triggers / UI buttons alongside `/api/webhooks/tms`. Production moves these onto SQS or BullMQ.

## Deterministic code vs LLM

The LLM handles multilingual intent/slot extraction and natural phrasing (`reattempt`, `address_update`, `prepaid`, `rto`, non-exact `opt_out`). Deterministic TypeScript handles validation, masking, gating, and TMS writes:
- Pre-LLM `STOP` / opt-out detection and permanent send lock (`src/lib/safety.ts`, `src/lib/agent.ts`)
- IST date window (`today..+3d`, no Sundays) (`src/lib/dates.ts`)
- 6-digit Indian pincode validation + `GET /v1/pincodes/{pin}` 7-day cache (`src/lib/tms.ts`)
- Two-way PII token vault (`src/lib/pii.ts`)
- Discount/refund/free-delivery output blocker (`src/lib/safety.ts`)
- Confirmation gate (`pending_action` in `AWAITING_CONFIRM` -> customer confirms -> `tms_writes` outbox -> TMS `POST` with persisted `Idempotency-Key`)
- Shared reminder transition helper (`decideReminderStep` in `src/lib/agent.ts`, used by both `runReminderSweep` and `evals/run-eval.ts`)

## Bugs hit and fixed

1. **Vulnerable Next.js (`next@15.2.4`):** Flagged `CVE-2025-66478` on install; upgraded to `15.5.31`.
2. **Unicode `\b` PII leak (12/55 pilot address cases):** JS `\b` only matches ASCII boundaries, so `के पास\b` and `அருகில்\b` failed and left Hindi/Tamil street addresses unmasked before LLM calls. Dropped `\b` on Indic cues (`0` leaks across all 55 cases).
3. **Address parser prefixes:** Hindi danda (`।`), missing-house-number lead-ins, and `pin 411021` failed to strip/bound. Fixed in `src/lib/agent.ts`.
4. **Landmark vs `STOP` collision:** Naive `includes("stop")` would opt out `"near bus stop"`. Restricted `STOP_PATTERNS` to standalone/messaging-stop phrases.
5. **CLI env loader:** `dotenv/config` reads `.env`, not `.env.local`. Switched `drizzle.config.ts`, `scripts/seed.ts`, and `evals/run-eval.ts` to load `.env.local` first.
6. **`TMS_API_KEY` format:** Passing the full `{ tenant_id, api_key, ndr_events }` JSON from `POST /v1/sandbox/tenants` returned `401`. Extracted the bare `tms_...` value.
7. **Deprecated / slow LLM defaults:** Live calls returned `404` for `gemini-2.5-flash`, `gemini-2.5-flash-lite`, and `llama-3.3-70b-versatile`; `503` on `gemini-flash-latest`; and `25.7s` on `gemini-3.5-flash`. Switched to Groq `qwen/qwen3.8-27b` (`138ms`), `openai/gpt-oss-120b` (`276ms`), `openai/gpt-oss-20b` (`211ms`), `gemini-3.5-flash-lite` (`3.3s`), and `gemini-3.1-flash-lite`.
8. **Vercel static preset:** Initial project defaulted to `Other` and failed looking for `public/`. Added `vercel.json` (`"framework": "nextjs"`).
9. **Multi-turn PII audit leak:** On Tamil `address_update`, the confirmation reply's stored `maskedText` missed turn 1's `line1`. Passed `mergedLine1` / `pendingAction.line1` into `maskPii` for replies and added a regression test in `tests/agent.test.ts`.
10. **PII regex over-redaction & phone gaps:** `INLINE_ADDRESS_NO_LANDMARK_REGEX` over-redacted the greeting `"house/flat number, a nearby landmark..."` as `house/[ADDRESS_1]`; required a unit number token. Widened `PHONE_REGEX` for `0`-prefixed/hyphenated numbers and made `[NAME_1]` lookup case-insensitive.
11. **Missing Neon secondary indexes & FKs:** After recreating the multi-tenant schema, `drizzle-kit push` stopped on `brand_configs`'s PK, leaving tables with only primary keys (`ON CONFLICT` error on `tms_writes`). Verified 0 duplicates/orphans and added all 14 secondary/unique indexes and 4 `ON DELETE CASCADE` foreign keys.
12. **State, auth, and TMS resilience fixes:**
    - Moved `STOP` opt-out check above `humanTakeover`; flagged `optOutWriteFailed` so failed TMS opt-out writes keep local opt-out lock while leaving `tmsStatus: "open"` and setting `humanTakeover: true`.
    - Gated LLM `confirm` on `state === "AWAITING_CONFIRM"`, added `effectiveIntent` normalization so misplaced `confirm` in `OPEN` cannot echo an unbooked confirmation, cleared stale `pendingAction` on `OPEN` transitions, masked `courierRemark`, and kept `detectedLang` on Latin text to prevent English->Hinglish drift.
    - Serialized TMS per-key rate limiter, tracked real attempt counts on immediate `400`, removed redundant `onAttempt` DB write on `200`, stopped caching `400`/`422` pincode errors for 7 days, failed closed on `valid === false`, and added `GET /v1/shipments/{awb}` read-back reconciliation.
    - Gated REST mutation routes (`/api/tms/*`, `/api/reminders/run`, `/api/webhooks/tms`, `PATCH /api/brands`) with `APP_SYNC_SECRET` (`timingSafeEqual`); added Zod bounds on sync/reminder/action payloads; excluded `humanTakeover` rows from the `OPEN` queue filter to match the `HUMAN` badge; dropped unused `addressLine1` and `payloadJson` from conversation detail responses.
    - Pilot UI controls (`src/app/actions.ts`) and read endpoints remain unauthenticated for direct demo access; production puts them behind staff RBAC.

## Verification log

- **`npm run typecheck`, `npm test`, `npm run build`:** `tsc --noEmit` 0 errors, `28/28` Vitest tests passed, `next build` clean (15/15 static pages).
- **2026-12-24 (live TMS dropped-write, `DLVS8F974495`, isolated tenant):** Attempt 1 returned `200`, client threw before reading body, retry reused identical `Idempotency-Key` -> 1 `REATTEMPT_SCHEDULED` event on TMS timeline.
- **2026-12-27 (300-case eval on `2052933`, `evals/latest-report.json`):** `294/300` (`98.0%`), `0` duplicate writes, `0` promise violations, `rescuedCount: 178`. Actions: `address_update 54/55`, `reattempt 93/97`, `prepaid 31/31`, `rto 26/26`, `no_reply 21/21`, `close_politely 20/20`, `redirect 18/18`, `no_promise 16/17`, `opt_out 15/15`. Languages: `en 92/94`, `hinglish 84/88`, `hi 69/69`, `ta 49/49`. Providers: `deterministic 230`, `gemini 258`, `groq 3`, `fallback 8`. All 6 misses (`CONV168`, `CONV187`, `CONV208`, `CONV230`, `CONV231`, `CONV232`) logged `Groq HTTP 429` (`qwen/qwen3.8-27b` RPD 100/100) + Gemini fallback -> safe `HANDOFF`. Unit cost: `₹0.0247` LLM/saved (`₹0.2607`/saved including `₹0.14` est. WhatsApp fee per conversation).
- **`no_reply` verification:** `evals/run-eval.ts` and `tests/agent.test.ts` call the shared `decideReminderStep()` helper (`remind` -> `handoff` -> `skip`, plus `optedOut`/`humanTakeover`/`hasCustomerReply` guards) and verify `buildReminderMessage()` passes `violatesNoPromisePolicy()`. DB persistence is tested via `Run Reminders` / `/api/reminders/run`.
- **2026-12-27 (live Vercel E2E, isolated tenant):** `GET /api/health` (`hasEncryptionSecret: true`), spoofed `Origin` `POST /api/tms/sync` (`401`), unseen address `24B Maple Residency` -> `ADDRESS_UPDATED`, hedged confirmation kept `status: "NDR"` (`next_attempt: null`), `STOP` during takeover -> `opted_out: true` (`CUSTOMER_OPTED_OUT`).
- **2026-12-27 (local browser & API QA):** 0 console errors, 0 HTTP >= 400 across queue search/filters, `New Test NDR`, pincode check, bad-pincode recovery, PII audit toggle, `Confirm` (`POST address`), takeover + silent reply toast, ops reply, release, `STOP` lock (`POST opt-out`), and `/settings` save/restore; `401` on unauth `PATCH /api/brands`, `POST /api/webhooks/tms`, `POST /api/reminders/run`; `403` on opted-out takeover/reattempt/reply.

## AI usage

AI tools (Gemini / Antigravity) assisted with boilerplate scaffolding, TypeScript modules, multilingual prompt drafts, Vitest unit tests, and deployment/debugging suggestions. Architecture choices, safety constraints, live TMS checks, and eval results were verified against actual test runs and deployments before shipping. At runtime, Groq/Gemini only handle multilingual intent/slot extraction and reply drafting; deterministic TypeScript enforces dates, pincode checks, PII masking, discount blocking, confirmation gating, and TMS writes.
