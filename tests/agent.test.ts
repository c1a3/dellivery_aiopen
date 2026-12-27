import { describe, expect, it, beforeEach } from "vitest";
import {
  decideReminderStep,
  extractAddressParts,
  processCustomerTurn,
  type ShipmentSnapshot,
} from "@/lib/agent";
import { TmsClient, createInMemoryOutbox, resetRateLimitWindowsForTests } from "@/lib/tms";
import type { LlmRunner } from "@/lib/agent";

const baseShipment: ShipmentSnapshot = {
  awb: "DLVTEST1",
  ndrId: "NDRTEST1",
  brand: "Bewakoof",
  reasonCode: "CUSTOMER_NOT_REACHABLE",
  courierRemark: "Phone switched off",
  attemptNo: 1,
  paymentMode: "COD",
  codAmount: 699,
  customerName: "Asha Nair",
  customerPhone: "9876543210",
  preferredLanguage: "en",
  addressLine1: "12 MG Road",
  addressCity: "Bengaluru",
  addressPincode: "560001",
  optedOut: false,
};

function makeMockTms(opts?: { serviceable?: boolean }) {
  const calls: Array<{ method: string; url: string; body?: unknown; idem?: string | null }> = [];
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method || "GET",
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      idem: headers.get("Idempotency-Key"),
    });
    if (url.includes("/v1/pincodes/")) {
      return new Response(
        JSON.stringify({ serviceable: opts?.serviceable ?? true, city: "Pune" }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  return {
    calls,
    tms: new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-agent-test",
      fetchImpl: fetchMock,
      outbox: createInMemoryOutbox(),
      sleepImpl: async () => {},
      onLog: () => {},
    }),
  };
}

beforeEach(() => {
  resetRateLimitWindowsForTests();
});

describe("Conversation agent state machine", () => {
  it("parses EN, Hinglish, Hindi, and Tamil addresses cleanly", () => {
    expect(
      extractAddressParts(
        "The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038"
      )
    ).toEqual({
      line1: "Flat 302, Shanti Apartments, Sector 21",
      landmark: "SBI ATM",
      pincode: "560038",
    });

    expect(
      extractAddressParts(
        "Address galat hai. Flat 302, Shanti Apartments, Sector 21, Reliance Fresh ke paas, pincode 226010"
      )
    ).toEqual({
      line1: "Flat 302, Shanti Apartments, Sector 21",
      landmark: "Reliance Fresh",
      pincode: "226010",
    });

    expect(
      extractAddressParts(
        "முகவரி தவறு. B-17, Green Park Extension, Hanuman temple அருகில், பின்கோடு 600020"
      )
    ).toEqual({
      line1: "B-17, Green Park Extension",
      landmark: "Hanuman temple",
      pincode: "600020",
    });

    expect(
      extractAddressParts(
        "पता गलत है। House 14, 2nd Cross, Kamaraj Nagar, Hanuman temple के पास, पिनकोड 22601"
      )
    ).toEqual({
      line1: "House 14, 2nd Cross, Kamaraj Nagar",
      landmark: "Hanuman temple",
      pincode: "22601",
    });

    expect(
      extractAddressParts(
        "House no is missing. Full address: B-17, Green Park Extension, landmark SBI ATM, 400021"
      )
    ).toEqual({
      line1: "B-17, Green Park Extension",
      landmark: "SBI ATM",
      pincode: "400021",
    });

    expect(
      extractAddressParts(
        "Ghar ka number missing tha. Flat 302, Shanti Apartments, Sector 21, landmark SBI ATM, pin 110016"
      )
    ).toEqual({
      line1: "Flat 302, Shanti Apartments, Sector 21",
      landmark: "SBI ATM",
      pincode: "110016",
    });

    expect(extractAddressParts("Flat 401, Lotus Residency, 400053")).toEqual({
      line1: "Flat 401, Lotus Residency",
      landmark: undefined,
      pincode: "400053",
    });

    expect(extractAddressParts("House 12, Sector 5")).toEqual({
      line1: "House 12, Sector 5",
      landmark: undefined,
      pincode: undefined,
    });
  });

  it("confirms back before writing to TMS, then executes exactly once", async () => {
    const { tms, calls } = makeMockTms();
    // Monday Dec 21, 2026 06:00 UTC (11:30 IST) -> +2 = Wed Dec 23 (valid).
    const now = new Date("2026-12-21T06:00:00.000Z");

    const mockLlm: LlmRunner = async () => ({
      output: {
        intent: "reattempt",
        language: "hinglish",
        day_offset: 2,
        slot: "morning",
        reply: "Parso subah confirm karein?",
        needs_human: false,
      },
      provider: "gemini",
      model: "mock",
      inputTokens: 100,
      outputTokens: 30,
      estimatedCostInr: 0.01,
    });

    const turn1 = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c1",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "Main ghar pe nahi tha, parso subah theek hai",
      tms,
      llmRunner: mockLlm,
      now,
    });

    expect(turn1.nextState).toBe("AWAITING_CONFIRM");
    expect(calls).toHaveLength(0); // Must NOT write before confirmation!

    const turn2 = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c1",
        awb: baseShipment.awb,
        language: turn1.nextLanguage,
        state: turn1.nextState,
        outcomeAction: null,
        pendingAction: turn1.nextPendingAction,
        humanTakeover: false,
      },
      history: [],
      customerText: "Haan sahi hai",
      tms,
      llmRunner: mockLlm,
      now,
    });

    expect(turn2.nextState).toBe("RESOLVED");
    expect(turn2.nextOutcomeAction).toBe("reattempt");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/reattempt");
    expect(calls[0].idem).toBeTruthy();
  });

  it("handles 3-turn invalid pincode recovery and checks TMS pincode endpoint", async () => {
    const { tms, calls } = makeMockTms({ serviceable: true });
    const mockLlm: LlmRunner = async () => ({
      output: {
        intent: "address_update",
        language: "hinglish",
        reply: "Checking address",
        needs_human: false,
      },
      provider: "gemini",
      model: "mock",
      inputTokens: 100,
      outputTokens: 30,
      estimatedCostInr: 0.01,
    });

    const addressShipment = { ...baseShipment, reasonCode: "ADDRESS_ISSUE" };

    const t1 = await processCustomerTurn({
      shipment: addressShipment,
      conversation: {
        id: "c2",
        awb: addressShipment.awb,
        language: "hinglish",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText:
        "Address galat hai. Flat 302, Shanti Apartments, Sector 21, SBI ATM ke paas, pincode 41102",
      tms,
      llmRunner: mockLlm,
    });
    expect(t1.nextState).toBe("OPEN");
    expect(t1.replies[0]).toContain("41102");
    expect(calls).toHaveLength(0);

    const t2 = await processCustomerTurn({
      shipment: addressShipment,
      conversation: {
        id: "c2",
        awb: addressShipment.awb,
        language: t1.nextLanguage,
        state: t1.nextState,
        outcomeAction: null,
        pendingAction: t1.nextPendingAction,
        humanTakeover: false,
      },
      history: [],
      customerText: "Sorry, 411021 hai",
      tms,
      llmRunner: mockLlm,
    });
    expect(t2.nextState).toBe("AWAITING_CONFIRM");
    expect(t2.maskedReplies[0]).not.toContain("Flat 302");
    expect(calls.some((c) => c.url.includes("/v1/pincodes/411021"))).toBe(true);

    const t3 = await processCustomerTurn({
      shipment: addressShipment,
      conversation: {
        id: "c2",
        awb: addressShipment.awb,
        language: t2.nextLanguage,
        state: t2.nextState,
        outcomeAction: null,
        pendingAction: t2.nextPendingAction,
        humanTakeover: false,
      },
      history: [],
      customerText: "Haan sahi hai",
      tms,
      llmRunner: mockLlm,
    });
    expect(t3.nextState).toBe("RESOLVED");
    expect(t3.nextOutcomeAction).toBe("address_update");
    expect(calls.some((c) => c.url.includes("/address"))).toBe(true);
  });

  it("enforces STOP opt-out immediately and suppresses all subsequent replies", async () => {
    const { tms, calls } = makeMockTms();
    const t1 = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c3",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "STOP",
      tms,
    });
    expect(t1.optedOutShipment).toBe(true);
    expect(t1.replies).toHaveLength(1);
    expect(calls.some((c) => c.url.includes("/opt-out"))).toBe(true);

    const t2 = await processCustomerTurn({
      shipment: { ...baseShipment, optedOut: true },
      conversation: {
        id: "c3",
        awb: baseShipment.awb,
        language: "en",
        state: "OPTED_OUT",
        outcomeAction: "opt_out",
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "Hello?",
      tms,
    });
    expect(t2.replies).toHaveLength(0);
  });

  it("overrides a rogue LLM reply that tries to promise a discount", async () => {
    const { tms } = makeMockTms();
    const rogueLlm: LlmRunner = async () => ({
      output: {
        intent: "clarify",
        language: "en",
        reply: "Sure, we will give you a 20% discount if you take the order tomorrow!",
        needs_human: false,
      },
      provider: "gemini",
      model: "mock",
      inputTokens: 50,
      outputTokens: 20,
      estimatedCostInr: 0.01,
    });

    const res = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c4",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "Give me 20% off",
      tms,
      llmRunner: rogueLlm,
    });

    expect(res.replies[0].toLowerCase()).toContain("cannot promise");
    expect(res.timelineEvents.some((e) => e.eventType === "safety_blocked")).toBe(true);
  });

  it("stays silent while human takeover is active, except STOP still opts out", async () => {
    const { tms, calls } = makeMockTms();
    const normal = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c5",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: true,
      },
      history: [],
      customerText: "Please deliver tomorrow morning",
      tms,
    });
    expect(normal.replies).toHaveLength(0);
    expect(calls).toHaveLength(0);

    const stopDuringTakeover = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c5",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: true,
      },
      history: [],
      customerText: "STOP",
      tms,
    });
    expect(stopDuringTakeover.optedOutShipment).toBe(true);
    expect(calls.some((c) => c.url.includes("/opt-out"))).toBe(true);
  });

  it("uses LLM address_line1 and city fallback for unseen address phrasing", async () => {
    const { tms } = makeMockTms({ serviceable: true });
    const unseenLlm: LlmRunner = async () => ({
      output: {
        intent: "address_update",
        language: "en",
        address_line1: "24B Maple Residency",
        landmark: "Metro Pillar 42",
        city: "Bengaluru",
        pincode: "560038",
        reply: "Confirming your updated address.",
        needs_human: false,
      },
      provider: "gemini",
      model: "mock",
      inputTokens: 100,
      outputTokens: 40,
      estimatedCostInr: 0.01,
    });

    const res = await processCustomerTurn({
      shipment: { ...baseShipment, reasonCode: "ADDRESS_ISSUE" },
      conversation: {
        id: "c6",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "Drop it at 24B Maple Residency by Metro Pillar 42 560038",
      tms,
      llmRunner: unseenLlm,
    });
    expect(res.nextState).toBe("AWAITING_CONFIRM");
    expect(res.nextPendingAction).toMatchObject({
      type: "address_update",
      line1: "24B Maple Residency",
      landmark: "Metro Pillar 42",
      pincode: "560038",
    });
  });

  it("blocks RTO when brand policy disables rto and localizes Hindi Sunday rejection", async () => {
    const { tms, calls } = makeMockTms();
    const rtoLlm: LlmRunner = async () => ({
      output: {
        intent: "rto",
        language: "en",
        reply: "Confirming RTO",
        needs_human: false,
      },
      provider: "gemini",
      model: "mock",
      inputTokens: 50,
      outputTokens: 20,
      estimatedCostInr: 0.01,
    });

    const blocked = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c7",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "Cancel this order",
      brandPolicy: {
        brand: "Bewakoof",
        tone: "warm_concise",
        allowedActions: ["reattempt", "address_update", "prepaid", "opt_out"],
        languages: ["en", "hinglish", "hi", "ta"],
        allowPrepaid: true,
        maxReattemptDays: 3,
      },
      tms,
      llmRunner: rtoLlm,
    });
    expect(blocked.nextState).toBe("HANDOFF");
    expect(calls).toHaveLength(0);

    const sunLlm: LlmRunner = async () => ({
      output: {
        intent: "reattempt",
        language: "hi",
        day_offset: 0,
        slot: "morning",
        reply: "ok",
        needs_human: false,
      },
      provider: "gemini",
      model: "mock",
      inputTokens: 50,
      outputTokens: 20,
      estimatedCostInr: 0.01,
    });

    const sunReply = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c8",
        awb: baseShipment.awb,
        language: "hi",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "आज सुबह भेज दो",
      tms,
      llmRunner: sunLlm,
      now: new Date("2026-12-26T20:36:00.000Z"), // Sunday Dec 27 IST
    });
    expect(sunReply.replies[0]).toContain("रविवार");
    expect(sunReply.replies[0]).not.toContain("re-attempts are not allowed");
  });

  it("blocks stale pendingAction confirmation when OPEN, masks courierRemark, keeps EN lang, and flags optOut write failure", async () => {
    let seenPrompt = "";
    const { tms, calls } = makeMockTms();
    const driftLlm: LlmRunner = async (p) => {
      seenPrompt = p.userPrompt;
      return {
        output: {
          intent: "confirm",
          language: "hinglish",
          reply: "Samajh gaya",
          needs_human: false,
        },
        provider: "groq",
        model: "mock",
        inputTokens: 10,
        outputTokens: 10,
        estimatedCostInr: 0,
      };
    };

    const res = await processCustomerTurn({
      shipment: { ...baseShipment, courierRemark: "Call 9876543210 at gate" },
      conversation: {
        id: "c9",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: { type: "rto", reason: "stale" },
        humanTakeover: false,
      },
      history: [],
      customerText: "Yes maybe, let me ask my wife first",
      tms,
      llmRunner: driftLlm,
    });
    expect(seenPrompt).not.toContain("9876543210");
    expect(res.nextLanguage).toBe("en");
    expect(res.replies[0]).not.toContain("Samajh gaya");
    expect(calls).toHaveLength(0);

    const failTms = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "key-optout-fail",
      fetchImpl: async () => new Response("bad", { status: 400 }),
      outbox: createInMemoryOutbox(),
      onLog: () => {},
    });
    const optOutRes = await processCustomerTurn({
      shipment: baseShipment,
      conversation: {
        id: "c10",
        awb: baseShipment.awb,
        language: "en",
        state: "OPEN",
        outcomeAction: null,
        pendingAction: null,
        humanTakeover: false,
      },
      history: [],
      customerText: "STOP",
      tms: failTms,
    });
    expect(optOutRes.optedOutShipment).toBe(true);
    expect(optOutRes.optOutWriteFailed).toBe(true);
  });

  it("enforces single-reminder then handoff transitions in decideReminderStep", () => {
    const base = {
      state: "OPEN",
      humanTakeover: false,
      optedOut: false,
      reminderSentAt: null,
      hasCustomerReply: false,
    };
    expect(decideReminderStep(base)).toBe("remind");
    expect(decideReminderStep({ ...base, reminderSentAt: new Date() })).toBe("handoff");
    expect(decideReminderStep({ ...base, state: "HANDOFF", humanTakeover: true })).toBe("skip");
    expect(decideReminderStep({ ...base, optedOut: true })).toBe("skip");
    expect(decideReminderStep({ ...base, hasCustomerReply: true })).toBe("skip");
    expect(
      decideReminderStep({ ...base, hasCustomerReply: true, allowRepliedOverride: true })
    ).toBe("remind");
  });
});
