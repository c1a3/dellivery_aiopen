# Dellivery NDR Rescue Pilot — Discovery & Scoping Note

**Prepared by:** Forward Deployed Engineer (5-day placement)  
**Stakeholders:** Ritu Malhotra (Head of Last-Mile Ops), Fatima (NDR Desk Lead), Karan (TMS Engineer)  
**Date:** December 2026

---

## 1. Problem & Baseline

Dellivery ships cash-on-delivery (COD) orders for 2,000 D2C brands. Roughly **18% of COD shipments fail on the first delivery attempt** (NDR). Today, a 40-person NDR desk in Gurugram calls customers manually from a spreadsheet, reaching only **~35%**—usually after couriers have already marked parcels for return-to-origin (RTO). Each RTO costs the brand **INR 150–200** in two-way freight, driving brand churn.

Analysis of the 2,000-event pilot feed (`ndr_events.jsonl`, 10 brands, 10 cities, COD range INR 199–1,649):

| Failure reason | Count | Share | Pilot recovery lever |
| :--- | ---: | ---: | :--- |
| `CUSTOMER_NOT_REACHABLE` | 757 | 37.9% | Confirm & schedule re-attempt slot |
| `ADDRESS_ISSUE` | 462 | 23.1% | Collect house/flat, landmark & serviceable pincode |
| `FUTURE_DELIVERY_REQUESTED` | 270 | 13.5% | Reschedule within IST delivery window |
| `CUSTOMER_REFUSED` | 266 | 13.3% | Clarify once; confirm RTO without arguing |
| `COD_NOT_READY` | 245 | 12.3% | Offer prepaid link (zero discounts) |

Key data finding: **`preferred_language` is `null` on 613 / 2,000 events (30.7%)**. Initial outreach falls back to city-level heuristics (e.g., Chennai/Coimbatore → Tamil, Delhi/Jaipur/Lucknow/Patna/Mumbai → Hindi/Hinglish, Bengaluru/Hyderabad/Pune → English) and immediately switches to mirror the customer's actual reply language and script (`en`, `hinglish`, `hi` Devanagari, `ta` Tamil).

## 2. Users & Today's Workflow

- **End customer:** Wants fast clarity on *which* parcel failed and a frictionless way to fix slot/address/payment in their own language without phone tag.
- **NDR desk agent (Fatima's team):** Currently dials off static spreadsheets with no live chat history, manually re-keys outcomes into the TMS, and absorbs abusive calls.
- **Ops head (Ritu):** Needs daily visibility into contact rate, rescue rate, median time-to-resolve, and **cost per rescued shipment (target: < INR 10)**.
- **TMS team (Karan):** Protects a fragile legacy API (30 req/min/key, intermittent 5xx, dropped webhooks, **write responses that occasionally drop after succeeding**). Double-booked re-attempts trigger courier penalties.

**Current process:** Failed attempt → manual spreadsheet export → cold phone call (35% reach, often too late) → manual TMS update → courier penalty if retried blindly.

**Pilot workflow:** NDR event (webhook + paginated polling) → deterministic policy & language selection → WhatsApp-style chat outreach within 30 min → two-turn confirmation → **idempotent** TMS write-back (with pincode check before address updates) → live ops console with full event timeline & one-click human takeover.

## 3. Success Metrics (4-Week Pilot)

| Metric | Current Baseline | 4-Week Pilot Target | Guardrail |
| :--- | :--- | :--- | :--- |
| Pilot brand RTO rate | 31% | **< 24%** | Measured by brand & reason code |
| Re-attempt success rate | — | **> 70%** | Zero double-bookings on courier run |
| Median time to resolve | Manual (>hours) | **< 2 hours** | First outreach < 30 min post-NDR |
| Cost per rescued shipment | Manual desk payroll | **< INR 10** | Track LLM tokens + WhatsApp utility fee |
| Compliance / safety | Ad-hoc calls | **0** PII leaks / false promises | 100% `STOP` opt-outs honored instantly |

## 4. Scope vs. Non-Scope (5-Day Pilot)

**In scope**
- Resilient TMS client: pagination (`next_page == null`), per-key 30 RPM rate limiting, 429 `Retry-After` handling, 5xx/timeout exponential backoff, cached pincode serviceability lookup, and persisted `Idempotency-Key` outbox on every write.
- Hybrid conversation agent (deterministic state machine + LLM structured output) covering all 5 NDR reasons in English, Hinglish, Hindi (Devanagari), and Tamil script, with explicit confirmation before write-back, one-reminder-then-handoff, abuse de-escalation, and off-topic redirection.
- Two-way PII masking vault (phones, names, street addresses redacted before LLM prompts and logs), hard discount/refund/free-delivery output blocker, and instant `STOP` opt-out enforcement.
- Ops console: live filterable list, embedded WhatsApp-style customer chat simulator, human takeover, per-shipment event timeline, live KPIs, per-brand policy config (G2), and 300-conversation eval harness (G1).
- Automated grading hooks (`POST /api/eval/conversations` and `/api/eval/conversations/{id}/messages`) gated by `ENABLE_EVAL_HOOKS`.

**Explicitly out of scope (pilot)**
- Live Meta WhatsApp Business API BSP onboarding & template approvals (takes days; pilot validates flow using a WhatsApp-style web chat channel).
- Real PSTN telephony/TRAI DLT outbound calling (browser voice fallback demoed for no-reply cases; production integrates an India-compliant voice provider).
- Courier mobile app changes, payment gateway settlement, refund issuance, or brand-funded discount workflows.
- Permanent background worker infrastructure (Vercel serverless triggers polling/reminders via secured endpoints; production swaps to a durable queue such as SQS/BullMQ).

## 5. Key Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| Dropped write response on retry | Double re-attempt → courier penalty | Persist deterministic `Idempotency-Key` (`sha256` of `awb + ndr_id + action + payload`) **before** HTTP POST; reuse exact key on every retry. |
| Invalid delivery dates (Sunday / past / >+3d) | Failed TMS writes, missed runs | Compute dates strictly in `Asia/Kolkata`; reject Sundays deterministically before confirmation or TMS POST. |
| Unserviceable or truncated pincodes | Courier rejects parcel / wasted run | Regex validate 6-digit Indian pincode and call `GET /v1/pincodes/{pincode}` before accepting address updates (caught 11/55 sample address cases). |
| Hallucinated discounts / refunds | Brand bills Dellivery (happened last year) | Never expose promo tools; run deterministic post-generation regex/phrase blocker across EN/Hinglish/HI/TA before sending any reply. |
| PII in third-party LLM logs / free-tier training | Legal / DPDP violation | Replace phone, name, and street address with opaque tokens *before* LLM calls and structured logging; restore only for customer delivery / TMS writes. |
| Missed webhooks & 30 RPM throttling | Silent dropped NDRs or eval timeouts | Run paginated polling alongside webhooks; enforce per-`tms_api_key` limiter and cache pincode lookups. |
| LLM rate limits or provider outage | Broken conversations during peak/eval | Deterministic fast-paths (`STOP`, pincode check) + automatic Gemini → Groq provider fallback with strict Zod validation. |

## 6. Week-1 Live Rollout Plan

Start in **shadow + 10% pilot traffic** across 2 brands (one apparel, one personal care) for 48 hours: audit 100% of TMS write-backs against courier manifests, verify **0 duplicate re-attempts**, verify **< 2% false-handoff / complaint rate**, track opt-out spikes and ₹ cost per rescued shipment, and only ramp to 100% once human-audited outcome accuracy exceeds 95%.
