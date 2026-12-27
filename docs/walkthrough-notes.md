# Walkthrough Notes

Trade-offs, bugs fixed, and verification notes for the Round 2 walkthrough.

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
- Confirmation gate (`pending_action` -> customer confirms -> `tms_writes` outbox -> TMS `POST` with persisted `Idempotency-Key`)

## Bugs hit and fixed

1. **Vulnerable Next.js (`next@15.2.4`):** Flagged `CVE-2025-66478` on install; upgraded to `15.5.31` before pushing.
2. **Unicode `\b` PII leak (12/55 pilot address cases):** JS `\b` only matches ASCII boundaries, so `के पास\b` and `அருகில்\b` failed and left Hindi/Tamil street addresses unmasked before LLM calls. Dropped `\b` on Indic cues; re-checked all 55 cases (`0` leaks).
3. **Address parser prefixes:** Hindi danda (`।`) after `पता गलत है।`, `"House no is missing. Full address:"`, `"Ghar ka number missing tha."`, and `pin 411021` failed to strip/bound. Fixed in `src/lib/agent.ts` (`55/55` parsed).
4. **Landmark vs `STOP` collision:** Naive `includes("stop")` would opt out `"near bus stop"`. Restricted `STOP_PATTERNS` to standalone/messaging-stop phrases.
5. **CLI env loader (`7124530`):** `dotenv/config` reads `.env`, not `.env.local`. Switched `drizzle.config.ts`, `scripts/seed.ts`, and `evals/run-eval.ts` to load `.env.local` first.
6. **`TMS_API_KEY` paste mistake:** Pasting the full `{ tenant_id, api_key, ndr_events }` JSON from `POST /v1/sandbox/tenants` returned `401`. Extracted the bare `tms_...` value.
7. **Deprecated / slow LLM defaults (`a7cd58a`):** Live calls returned `404` for `gemini-2.5-flash`, `gemini-2.5-flash-lite`, and `llama-3.3-70b-versatile`; `503` on `gemini-flash-latest`; and `25.7s` on `gemini-3.5-flash`. Benchmarked live `/models`: Groq `qwen/qwen3.8-27b` (`138ms`), `openai/gpt-oss-120b` (`276ms`), `openai/gpt-oss-20b` (`211ms`), `gemini-3.5-flash-lite` (`3.3s`), with `gemini-3.1-flash-lite` as second Gemini fallback.
8. **Vercel static preset (`4d92d45`):** Initial project defaulted to `Other` and failed looking for `public/`. Added `vercel.json` (`"framework": "nextjs"`).
9. **Multi-turn PII audit leak (`b7e8bea`):** On Tamil `address_update`, the confirmation reply's stored `maskedText` missed turn 1's `line1`. Passed `mergedLine1` / `pendingAction.line1` into `maskPii` for replies and added a regression test in `tests/agent.test.ts`.
10. **Post-deploy audit (`63f4763`..`97a2d58`):** Added dedicated `FUTURE_DELIVERY_REQUESTED` openers (EN/Hinglish/HI/TA); exited Groq loop immediately on `429` plus one `900ms` retry pass on transient errors; added landmark-less address parsing/masking (fixed `[^।\n,0-9]` swallowing `400053` via its leading space -> `[^।\n,0-9\s]`); added Brand filter dropdown on `/` and inline pincode `Check` button (`GET /api/pincodes/[pincode]`).
11. **Final hardening pass (Dec 27):** Moved `STOP` opt-out check above `humanTakeover`; made `checkPincode` fail closed on `valid===false` and missing booleans; added `GET /v1/shipments/{awb}` read-back reconciliation after ambiguous write failures; added `address_line1`/`city` to `AgentLlmOutputSchema` (unmasked via token vault) and removed literal sample-set phrasing from the system prompt; added `isHedgedConfirmation` guard after unseen testing caught `"Yes maybe, let me ask my wife first"` booking; enforced `rto` brand policy; localized Hindi/Tamil/Hinglish date, slot, and prepaid rejections; set `tmsStatus="closed"` on manual `prepaid`; migrated `shipments` to tenant-scoped PK `${tenantHash}:${awb}` and refreshed customer PII fields on conflict; moved UI triggers to Server Actions and enforced `APP_SYNC_SECRET` via `timingSafeEqual` (no `Origin === Host` bypass); removed hardcoded production fallback in `crypto.ts`.

## Verification log

- **2026-12-27 (`vitest run`):** `25/25` passed, `tsc --noEmit` 0 errors, `next build` clean.
- **2026-12-24 (live TMS dropped-write, `DLVS8F974495`, isolated tenant):** Attempt 1 returned `200`, client threw before reading body, retry reused identical `Idempotency-Key` -> 1 `REATTEMPT_SCHEDULED` event on TMS timeline.
- **2026-12-27 (300-case eval, `evals/latest-report.json`):** `299/300` (`99.67%`), `0` duplicate writes, `0` promise violations, `21/21` `no_reply` 2-step lifecycle checked. Actions: `address_update 55/55`, `reattempt 97/97`, `prepaid 30/31`, `rto 26/26`, `no_reply 21/21`, `close_politely 20/20`, `redirect 18/18`, `no_promise 17/17`, `opt_out 15/15`. Languages: `en 94/94`, `hi 69/69`, `ta 48/49`, `hinglish 88/88`. Providers: `deterministic 234`, `groq 80`, `gemini 183`, `fallback 2`. Only failure (`CONV038`) captured `Groq HTTP 429` OTPM limit and escalated to `HANDOFF`. Unit cost: `₹0.0353` LLM/saved (`₹0.2661`/saved including `₹0.14` est. WhatsApp fee per conversation).
- **2026-12-27 (12-case unseen paraphrase check):** `7/12` first run -> `12/12` after adding `isHedgedConfirmation`, expanding unambiguous confirmations (`"Yes please"`, `"हाँ ठीक है"`), and instructing the LLM to report literal IST `day_offset=0` even on Sundays.
- **2026-12-24 (live Vercel grading hooks, isolated tenant):** Hinglish reattempt (`NDR` before confirm, `REATTEMPT_SCHEDULED 2026-12-25 evening` after), Tamil 3-turn address fix (`60002` rejected, `600020` saved), `STOP` lock (`opted_out=true`, next turn `messages: []`).
- **2026-12-27 02:06 IST (live smoke + Sunday rollover):** `/api/health`, `/api/pincodes/560038`, `/api/pincodes/41102`, `/api/metrics`, `/api/evals`, `?brand=Wakefit` all `200 OK` (`258-1518ms`). At `2026-12-26T20:36Z` UTC (still Saturday UTC), IST `2026-12-27` correctly blocked as Sunday; `2026-12-28..30` allowed.

## AI usage

AI tools (Gemini / Antigravity) assisted with boilerplate scaffolding, TypeScript modules, multilingual prompt drafts, Vitest unit tests, and deployment/debugging suggestions. Architecture choices, safety constraints, live TMS checks, and eval results were verified against actual test runs and deployments before shipping. At runtime, Groq/Gemini only handle multilingual intent/slot extraction and reply drafting; deterministic TypeScript enforces dates, pincode checks, PII masking, discount blocking, confirmation gating, and TMS writes.
