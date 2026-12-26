# Dellivery NDR Desk: Discovery Note

Stakeholders: Ritu Malhotra (Last-Mile Ops), Fatima (NDR Desk), Karan (TMS)
Date: December 2026

## 1. Problem and pilot data

Roughly 18% of Dellivery's COD shipments fail on the first delivery attempt. A 40-person Gurugram desk calls customers from spreadsheets and reaches ~35%, often after parcels are already marked RTO. Each RTO costs the brand INR 150-200 in two-way freight.

Breakdown from the supplied `ndr_events.jsonl` feed (2,000 events, 10 brands, 10 cities, COD INR 199-1,649, attempts 1-2; kept outside git):

| `reason_code` | Count | Share | Pilot action |
| :--- | ---: | ---: | :--- |
| `CUSTOMER_NOT_REACHABLE` | 757 | 37.9% | Confirm and schedule re-attempt |
| `ADDRESS_ISSUE` | 462 | 23.1% | Collect line1, landmark, serviceable pincode |
| `FUTURE_DELIVERY_REQUESTED` | 270 | 13.5% | Reschedule within IST window |
| `CUSTOMER_REFUSED` | 266 | 13.3% | Clarify once; confirm RTO without arguing |
| `COD_NOT_READY` | 245 | 12.3% | Offer prepaid link (no discounts) |

`preferred_language` is `null` in 613 / 2,000 events (30.7%). Initial outreach falls back to city (`chennai`, `coimbatore`, `madurai` -> `ta`; `delhi`, `jaipur`, `lucknow`, `patna`, `mumbai` -> `hinglish`; others -> `en`), then switches to the customer's reply language and script.

## 2. Users and workflow

- Customer: wants clarity on which order failed and a quick way to fix slot, address, or payment in their language.
- NDR desk (Fatima): queue with chat history, takeover/manual reply, and opt-out locks instead of spreadsheets.
- Ops head (Ritu): contacted, resolved, median time to resolve, and cost per rescued shipment (< INR 10).
- TMS team (Karan): legacy API capped at 30 req/min/key, intermittent 5xx, dropped webhooks, and write calls that can commit server-side while losing the HTTP response. Double reschedules penalize couriers.

Current: failed attempt -> spreadsheet -> cold call (35% reach) -> manual TMS edit.
Pilot: NDR event (webhook + polling) -> opener -> confirmation (2 turns, or 3 on invalid pincode) -> idempotent TMS write-back (pincode check first on address updates) -> ops queue with takeover and timeline.

## 3. Success metrics (4-week pilot)

| Metric | Baseline | Target | Guardrail |
| :--- | :--- | :--- | :--- |
| Pilot brand RTO rate | 31% | < 24% | Split by brand and reason |
| Re-attempt success rate | not provided | > 70% | 0 double-bookings |
| Median time to resolve | not provided | < 2 hours | First outreach < 30 min (prod worker) |
| Cost per rescued shipment | desk payroll | < INR 10 | LLM tokens + WhatsApp fee |
| Safety / compliance | ad-hoc calls | 0 leaks / false promises | `STOP` opt-outs locked |

Baseline caveats: the 18% first-attempt COD fail rate and 31% pilot-brand RTO rate come from different denominators and should not be treated as one funnel. Outcomes written to the TMS are provisional rescues until the courier completes the next delivery. Cost numbers reported by the app use estimated list-price token rates, not billed spend.

## 4. Scope and non-scope

In scope:
- Resilient TMS client: `next_page` pagination, per-key 28 RPM limiter, `429 Retry-After`, 5xx/timeout backoff, cached pincode check, persisted `Idempotency-Key` outbox.
- Hybrid agent for all 5 reasons in EN, Hinglish, Hindi Devanagari, and Tamil script; confirmation before writes; one reminder then handoff; polite close on abuse; off-topic redirect.
- PII masking before LLM prompts and TMS logs, discount/refund output blocker, instant `STOP` opt-out lock.
- Ops console (queue, brand/state/reason/language filters, WhatsApp-style simulator, takeover, manual actions, timeline, KPIs), per-brand policy config, 300-case eval harness, and `/api/eval/*` hooks gated by `ENABLE_EVAL_HOOKS`.

Out of scope:
- Meta WhatsApp Business API onboarding and template approvals (in-app chat simulator used for pilot).
- Real PSTN / TRAI DLT outbound calling (browser Web Speech demo only).
- Payment settlement, refunds, discount workflows, courier app changes, and staff login/RBAC.
- Persistent queue/worker infrastructure (production swaps serverless triggers for SQS/BullMQ).

## 5. Risks and sandbox quirks

| Risk / quirk | Impact | Mitigation |
| :--- | :--- | :--- |
| Dropped write response on retry | Double reschedule / penalty | Persist `ndr_${sha256.slice(0, 32)}` before `POST`; reuse exact key on retry. |
| Sunday / out-of-window date | Failed TMS write | Compute dates in `Asia/Kolkata`; block Sundays and outside `today..+3d`. |
| Truncated / unserviceable pincode | Wasted courier run | 11/55 `address_update` rows in `evals/sample_conversations.jsonl` had 5-digit pins; format check + `GET /v1/pincodes/{pin}`. |
| Refund / discount promise | Brand bills Dellivery | No promo tools; regex/sentence output blocker runs before send. |
| PII in third-party LLM logs | Legal / DPDP risk | Mask phones, emails, names, and street addresses before prompts and TMS logs. |
| LLM `429` / `5xx` bursts | Dropped turns | Deterministic fast-paths + Groq->Gemini cascade + one `900ms` retry pass. |
| Sandbox: wrapped tenant key JSON | `401` if pasted verbatim | `POST /v1/sandbox/tenants` returns `{ tenant_id, api_key, ndr_events }`; use `api_key` only. |
| Sandbox: pincode response | Null city on lookup | `GET /v1/pincodes/{pin}` returns `{ pincode, valid, serviceable }` (`city: null`); keep shipment city. |

## 6. Week-1 rollout

Start in shadow + 10% traffic across 2 brands for 48 hours. Audit 100% of TMS writes against courier manifests, confirm 0 duplicate re-attempts, monitor opt-out and complaint rates, track billed WhatsApp + LLM cost per delivered rescue, and ramp only after human-audited intent and slot accuracy stays above 95%.
