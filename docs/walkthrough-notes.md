# Walkthrough Notes (Living Log)

Real engineering decisions, trade-offs, bugs encountered, and honest record of AI usage — updated as each milestone is built so every detail can be explained cleanly in the 15–20 min Round 2 walkthrough.

## Architecture Choice: Single Next.js TypeScript App + Neon Postgres
- **Why not Python + FastAPI + separate frontend?** Running two hosted services on free tiers introduces container sleep cold-starts (15–50s on Render/Railway) that risk timing out AccioJob's automated eval hooks. One Next.js App Router app on Vercel gives fast cold starts, one language, one deploy, and stays live past Jan 31, 2027 at ₹0.
- **Why Neon instead of Render Free Postgres?** Render Free Postgres expires after 30 days (would die before Jan 31, 2027). Supabase Free pauses after 7 days of inactivity. Neon scales to zero safely without expiring.
- **Trade-off admitted openly:** Vercel serverless functions do not host an infinite background polling loop, so polling (`POST /api/tms/sync`) and reminder sweeps (`POST /api/reminders/run`) are triggered via secured endpoints / ops console controls / webhook receiver. In production, those move onto a dedicated queue worker (SQS / BullMQ).

## Where Deterministic Code Is Used Instead of AI
- `STOP` / opt-out detection (EN, Hinglish, Hindi, Tamil) — zero LLM risk, instant TMS opt-out + hard lock.
- Date validation (`Asia/Kolkata`, `today` to `+3 days`, **no Sundays**) — LLMs get timezone/day-of-week wrong.
- 6-digit Indian pincode format validation + `GET /v1/pincodes/{pincode}` serviceability check.
- PII masking before LLM prompts and logs (two-way token vault).
- Discount / refund / free-delivery promise blocker run on LLM output before sending.
- Confirmation gate (`pending_action` → customer confirms → `tms_writes` outbox → TMS POST with persisted `Idempotency-Key`).

## Bugs / Issues Found & Fixed
1. **Address parser edge cases across scripts (caught auditing `sample_conversations.jsonl`):**
   - Hindi sentences end with danda (`।`, `\u0964`) right after `पता गलत है।` — initial strip regex missed it, leaving the prefix inside `line1`.
   - Missing-house-number phrasings (`House no is missing. Full address: ...`, `Ghar ka number missing tha. ...`, and `pin 411021`) were not stripped/bounded properly. Fixed in `src/lib/agent.ts` and covered by unit tests.
2. **Gemini model alias drift:** Defaulted `GEMINI_MODEL` to `gemini-flash-latest` (overridable via env) instead of hardcoding an older version ID, paired with Groq `llama-3.3-70b-versatile` fallback.
3. **Landmark vs `STOP` false positive:** Naive `includes("stop")` would opt out customers giving landmarks like `"near bus stop"` or `"auto stop ke paas"`. Restricted `STOP_PATTERNS` to standalone `stop` or explicit messaging-stop phrases.
4. **Unicode `\b` bug in PII masking (caught running an audit over all 55 `address_update` samples):** JavaScript's `\b` word boundary only works for ASCII, so `के पास\b` and `அருகில்\b` failed to trigger — leaking 12/55 Hindi and Tamil street addresses before LLM calls. Removed `\b` on Indic cues and re-verified **0/55 PII leaks** across all scripts.
5. **Live LLM benchmark & deprecated model IDs:** Testing live returned `404` for `gemini-2.5-flash`, `gemini-2.5-flash-lite`, and `llama-3.3-70b-versatile`, `503` spikes on `gemini-flash-latest`, and `25.7s` latency on `gemini-3.5-flash`. Benchmarking the live catalogs showed Groq `qwen/qwen3.8-27b` (`138ms`), `openai/gpt-oss-120b` (`276ms`), and `gemini-3.5-flash-lite` (`3.3s`). Reordered `src/lib/llm.ts` to Groq primary with multi-model + cross-provider Gemini fallback.
6. **TMS_API_KEY onboarding mistake:** `POST /v1/sandbox/tenants` returns `{ tenant_id, api_key, ndr_events }`; pasting the whole JSON blob caused `401 UNAUTHORIZED`. Extracted the bare `tms_...` key and added clear docs so nobody repeats it.
7. **PII audit view asymmetry on multi-turn address updates (caught during live visual QA):** When a customer fixed a truncated pincode on turn 2, the stored `maskedText` on the bot's confirmation reply missed the `line1` gathered on turn 1. Now `maskPii` explicitly includes `addressLine1` from `pendingAction` / `mergedLine1` when recording `maskedReplies`.
8. **Post-deploy audit hardening:**
   - Added dedicated `FUTURE_DELIVERY_REQUESTED` openers across EN/Hinglish/HI/TA (previously fell back to `CUSTOMER_NOT_REACHABLE` text).
   - Fixed Groq `429` failover to jump straight to Gemini instead of burning 2 extra org-level `429` calls, plus 1 short transient retry pass.
   - Added landmark-less Indian address parsing + PII masking fallback (caught a regex whitespace bug where `[^।\n,0-9]` swallowed `400053` via the leading space).
   - Added the Brand filter dropdown on `/` and an inline TMS pincode serviceability `Check` button backed by `GET /api/pincodes/[pincode]`.

## Verified Live Results (2026-12-24)
- **Unit tests (`vitest run`):** `20 / 20` passed (5xx backoff, `429 Retry-After`, pagination, per-key limiter, dropped-write idempotency, IST Sunday rejection, PII round-trip, `STOP` lock, discount blocker, brand policy block, human takeover).
- **Live TMS dropped-write test (`DLVS8F974495` on isolated tenant):** Attempt 1 committed on Dellivery's real CloudFront TMS, then client dropped the response. Attempt 2 retried with the identical `Idempotency-Key`. Real TMS timeline recorded **1 `REATTEMPT_SCHEDULED` event** — zero double-bookings.
- **Full 300-case strict live eval (`evals/latest-report.json`, persisted to Neon):**
  - **297 / 300 passed (99.0%)** checking exact `day_offset`, `slot`, `line1`, `landmark`, `pincode`, rejected invalid pincodes, opt-outs, polite abuse close, off-topic redirect, and no-promise refusal.
  - Breakdown: `address_update 55/55`, `reattempt 94/97`, `prepaid 31/31`, `rto 26/26`, `no_reply 21/21`, `close_politely 20/20`, `redirect 18/18`, `no_promise 17/17`, `opt_out 15/15`.
  - By language: `en 94/94`, `hi 69/69`, `ta 49/49`, `hinglish 85/88`.
  - Provider distribution: `deterministic 232`, `groq 220`, `gemini 44` (automatic failover under free-tier `429`!), `fallback 3` (the **only 3 failures** — simultaneous Groq+Gemini rate-limit spikes that safely escalated to `HANDOFF` instead of hallucinating or crashing).
  - Cost: **₹0.075 / rescued shipment** (estimated LLM list price; ₹0 on free tiers), **₹0.215 / rescued** including estimated ₹0.14 Meta WhatsApp India utility fee — well under Ritu's **₹10** cap.

## Where AI Helped vs. What Was Verified Manually
- AI assisted with scaffolding, TypeScript boilerplate, multilingual prompt drafting, and unit-test generation.
- Every critical invariant (idempotency on dropped write responses, IST Sunday blocking, PII redaction round-trips, eval hook response shapes, and 300-conversation eval accuracy) is verified by automated tests and live sandbox runs.
