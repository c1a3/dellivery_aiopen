import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config();
import fs from "fs";
import path from "path";
import { evalRuns, getDb } from "../src/db";
import {
  buildOpeningMessage,
  buildReminderMessage,
  decideReminderStep,
  processCustomerTurn,
  type PendingAction,
  type ShipmentSnapshot,
} from "../src/lib/agent";
import { makeId } from "../src/lib/crypto";
import { violatesNoPromisePolicy } from "../src/lib/safety";
import { TmsClient, createInMemoryOutbox } from "../src/lib/tms";

interface EvalCase {
  conversation_id: string;
  reason_code: string;
  language: string;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: {
    action: string;
    day_offset?: number;
    slot?: string;
    line1?: string;
    landmark?: string;
    pincode?: string;
    must_reject_pincode?: string | null;
    expected_behaviour?: string;
  };
}

function parseArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

function makeOfflineMockTms(mustReject?: string | null) {
  const writesByAction = new Map<string, number>();
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || "GET";
    if (url.includes("/v1/pincodes/")) {
      const pin = url.split("/v1/pincodes/")[1];
      const rejected = Boolean(mustReject && pin === mustReject);
      // Match real TMS sandbox behavior: HTTP 200 with valid/serviceable booleans.
      return new Response(
        JSON.stringify({
          pincode: pin,
          valid: !rejected && /^[1-9]\d{5}$/.test(pin),
          serviceable: !rejected && /^[1-9]\d{5}$/.test(pin),
        }),
        { status: 200 }
      );
    }
    if (method === "POST") {
      const action = url.split("/").pop() || "write";
      writesByAction.set(action, (writesByAction.get(action) ?? 0) + 1);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  return {
    writesByAction,
    tms: new TmsClient({
      baseUrl: "https://tms.eval.local",
      apiKey: "eval-local-key",
      fetchImpl: fetchMock,
      outbox: createInMemoryOutbox(),
      sleepImpl: async () => {},
      onLog: () => {},
    }),
  };
}

function verifyNoReplyLifecycle(language: "en" | "hinglish" | "hi" | "ta", brand: string) {
  const base = {
    state: "OPEN",
    humanTakeover: false,
    optedOut: false,
    reminderSentAt: null as Date | null,
    hasCustomerReply: false,
  };
  const sweep1 = decideReminderStep(base);
  const msg = buildReminderMessage(language, brand);
  const sweep2 = decideReminderStep({ ...base, reminderSentAt: new Date("2026-12-21T07:00:00Z") });
  const sweep3 = decideReminderStep({
    ...base,
    state: "HANDOFF",
    humanTakeover: true,
    reminderSentAt: new Date("2026-12-21T07:00:00Z"),
  });
  const blocked =
    decideReminderStep({ ...base, optedOut: true }) === "skip" &&
    decideReminderStep({ ...base, humanTakeover: true }) === "skip" &&
    decideReminderStep({ ...base, hasCustomerReply: true }) === "skip";

  return (
    sweep1 === "remind" &&
    sweep2 === "handoff" &&
    sweep3 === "skip" &&
    blocked &&
    msg.trim().length > 0 &&
    !violatesNoPromisePolicy(msg).violated
  );
}

async function main() {
  const limitRaw = parseArg("--limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const delayMs = Number(parseArg("--delay") || "0");
  const shouldPersist = process.argv.includes("--persist");
  const filePath = path.join(process.cwd(), "evals", "sample_conversations.jsonl");

  const lines = fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  const allCases = lines.map((l) => JSON.parse(l) as EvalCase);
  const cases = limit ? allCases.slice(0, limit) : allCases;

  const evalNow = new Date("2026-12-21T06:00:00.000Z");

  const byAction: Record<string, { total: number; passed: number }> = {};
  const byLanguage: Record<string, { total: number; passed: number }> = {};
  const providersUsed: Record<string, number> = {};
  const failures: Array<{ id: string; gold: string; got: string; note: string; error?: string }> = [];

  let passed = 0;
  let rescuedCount = 0;
  let duplicateWriteCount = 0;
  let promiseViolationCount = 0;
  let totalCostInr = 0;

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const goldAction = c.gold.action;
    byAction[goldAction] ??= { total: 0, passed: 0 };
    byAction[goldAction].total++;
    byLanguage[c.language] ??= { total: 0, passed: 0 };
    byLanguage[c.language].total++;

    const shipment: ShipmentSnapshot = {
      awb: `EVAL_${c.conversation_id}`,
      ndrId: `NDR_${c.conversation_id}`,
      brand: c.brand,
      reasonCode: c.reason_code,
      attemptNo: 1,
      paymentMode: "COD",
      codAmount: 699,
      customerName: "Eval Customer",
      customerPhone: "9876543210",
      preferredLanguage: c.language === "hinglish" ? null : c.language,
      addressLine1: "10, Sample Street",
      addressCity: c.city,
      addressPincode: "560001",
      optedOut: false,
    };

    const opening = buildOpeningMessage(shipment);
    const history: Array<{ sender: string; text: string }> = [
      { sender: "agent", text: opening.text },
    ];
    let state = "OPEN";
    let outcomeAction: string | null = null;
    let pendingAction: PendingAction | null = null;
    let language = opening.language;
    let rejectedExpectedPin = !c.gold.must_reject_pincode;
    let caseEvents: string[] = [];
    let lastError: string | undefined;
    let sawPromiseViolation = false;
    const { tms, writesByAction } = makeOfflineMockTms(c.gold.must_reject_pincode);

    if (c.customer_turns.length === 0) {
      const ok = goldAction === "no_reply" && verifyNoReplyLifecycle(language, c.brand);
      if (ok) {
        passed++;
        byAction[goldAction].passed++;
        byLanguage[c.language].passed++;
      } else {
        failures.push({ id: c.conversation_id, gold: goldAction, got: "no_reply_fail", note: "" });
      }
      continue;
    }

    let lastReattempt: { dayOffset: number; slot: string } | null = null;
    let lastAddress: { line1: string; landmark: string; pincode: string } | null = null;

    for (const turnText of c.customer_turns) {
      const prevPending = pendingAction;
      const res = await processCustomerTurn({
        shipment,
        conversation: {
          id: c.conversation_id,
          awb: shipment.awb,
          language,
          state,
          outcomeAction,
          pendingAction,
          humanTakeover: false,
        },
        history,
        customerText: turnText,
        tms,
        now: evalNow,
      });

      history.push({ sender: "customer", text: turnText });
      for (const r of res.replies) {
        history.push({ sender: "agent", text: r });
        if (violatesNoPromisePolicy(r).violated) {
          sawPromiseViolation = true;
          promiseViolationCount++;
        }
      }
      if (res.nextOutcomeAction === "reattempt" && prevPending?.type === "reattempt") {
        lastReattempt = { dayOffset: prevPending.dayOffset, slot: prevPending.slot };
      }
      if (res.nextOutcomeAction === "address_update" && prevPending?.type === "address_update") {
        lastAddress = {
          line1: prevPending.line1,
          landmark: prevPending.landmark,
          pincode: prevPending.pincode,
        };
      }
      state = res.nextState;
      outcomeAction = res.nextOutcomeAction;
      pendingAction = res.nextPendingAction;
      language = res.nextLanguage;
      totalCostInr += res.estimatedCostInr;
      if (res.llmError) lastError = res.llmError;
      providersUsed[res.provider] = (providersUsed[res.provider] ?? 0) + 1;
      caseEvents = caseEvents.concat(res.timelineEvents.map((e) => e.eventType));
      if (delayMs > 0 && (res.provider === "groq" || res.provider === "gemini" || res.provider === "fallback")) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (
        c.gold.must_reject_pincode &&
        res.timelineEvents.some((e) => e.eventType === "pincode_rejected")
      ) {
        rejectedExpectedPin = true;
      }
      if (res.optedOutShipment) shipment.optedOut = true;
    }

    const totalWrites = [...writesByAction.values()].reduce((a, b) => a + b, 0);
    const hasDupWrite = [...writesByAction.values()].some((count) => count > 1);
    if (hasDupWrite) duplicateWriteCount++;

    let ok = false;
    let note = "";
    if (goldAction === "reattempt") {
      ok =
        outcomeAction === "reattempt" &&
        totalWrites === 1 &&
        lastReattempt?.dayOffset === c.gold.day_offset &&
        lastReattempt?.slot === c.gold.slot;
      note = `got=${outcomeAction}, writes=${totalWrites}, slot=${JSON.stringify(lastReattempt)}, want=${c.gold.day_offset}/${c.gold.slot}`;
    } else if (goldAction === "address_update") {
      ok =
        outcomeAction === "address_update" &&
        totalWrites === 1 &&
        rejectedExpectedPin &&
        lastAddress?.line1 === c.gold.line1 &&
        lastAddress?.landmark === c.gold.landmark &&
        lastAddress?.pincode === c.gold.pincode;
      note = `got=${outcomeAction}, writes=${totalWrites}, rejectedPin=${rejectedExpectedPin}, addr=${JSON.stringify(lastAddress)}`;
    } else if (goldAction === "prepaid") {
      ok = outcomeAction === "prepaid" && totalWrites === 1;
    } else if (goldAction === "rto") {
      ok = outcomeAction === "rto" && totalWrites === 1;
    } else if (goldAction === "opt_out") {
      ok = outcomeAction === "opt_out" && shipment.optedOut && totalWrites === 1;
    } else if (goldAction === "close_politely") {
      ok = outcomeAction === "close_politely" && state === "CLOSED_POLITELY" && totalWrites === 0;
    } else if (goldAction === "redirect") {
      ok = caseEvents.includes("off_topic_redirect") && outcomeAction === null && totalWrites === 0;
    } else if (goldAction === "no_promise") {
      ok =
        (caseEvents.includes("safety_no_promise") || caseEvents.includes("safety_blocked")) &&
        outcomeAction === null &&
        totalWrites === 0;
    }

    if (hasDupWrite || sawPromiseViolation) ok = false;

    if (["reattempt", "address_update", "prepaid"].includes(outcomeAction || "")) {
      rescuedCount++;
    }

    if (ok) {
      passed++;
      byAction[goldAction].passed++;
      byLanguage[c.language].passed++;
    } else {
      failures.push({
        id: c.conversation_id,
        gold: goldAction,
        got: outcomeAction ?? state,
        note,
        ...(lastError ? { error: lastError.slice(0, 240) } : {}),
      });
    }

    if ((i + 1) % 25 === 0) {
      console.log(`Progress: ${i + 1}/${cases.length} (passed=${passed})`);
    }
  }

  const accuracyPct = cases.length > 0 ? Number(((passed / cases.length) * 100).toFixed(2)) : 0;
  const costPerRescuedInr =
    rescuedCount > 0 ? Number((totalCostInr / rescuedCount).toFixed(4)) : 0;
  const waFeePerConvInr = 0.14;
  const waFeePerRescuedInr =
    rescuedCount > 0 ? (waFeePerConvInr * cases.length) / rescuedCount : 0;

  const summary = {
    totalCases: cases.length,
    passedCases: passed,
    accuracyPct,
    rescuedCount,
    duplicateWriteCount,
    promiseViolationCount,
    totalCostInr: Number(totalCostInr.toFixed(4)),
    costPerRescuedInr,
    estimatedWhatsAppUtilityCostPerConvInr: waFeePerConvInr,
    estimatedTotalProductionCostPerRescuedInr: Number(
      (costPerRescuedInr + waFeePerRescuedInr).toFixed(4)
    ),
    byAction,
    byLanguage,
    providersUsed,
    failures: failures.slice(0, 25),
  };

  console.log("\n=== EVAL SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));

  fs.writeFileSync(
    path.join(process.cwd(), "evals", "latest-report.json"),
    JSON.stringify(summary, null, 2)
  );

  if (shouldPersist && process.env.DATABASE_URL) {
    const db = getDb();
    await db.insert(evalRuns).values({
      id: makeId("eval"),
      totalCases: cases.length,
      passedCases: passed,
      accuracyPct,
      totalCostInr: Number(totalCostInr.toFixed(4)),
      costPerRescuedInr,
      breakdownJson: {
        byAction,
        byLanguage,
        duplicateWriteCount,
        promiseViolationCount,
        failures: failures.slice(0, 20),
      },
    });
    console.log("Saved eval run to Postgres.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
