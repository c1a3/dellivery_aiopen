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

## Where AI Helped vs. What Was Verified Manually
- AI assisted with scaffolding, TypeScript boilerplate, multilingual prompt drafting, and unit-test generation.
- Every critical invariant (idempotency on dropped write responses, IST Sunday blocking, PII redaction round-trips, eval hook response shapes, and 300-conversation eval accuracy) is verified by automated tests and live sandbox runs.
