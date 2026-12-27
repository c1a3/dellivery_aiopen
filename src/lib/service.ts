import { and, desc, eq, lte } from "drizzle-orm";
import {
  brandConfigs,
  conversations,
  getDb,
  messages,
  pincodeCache,
  shipments,
  timelineEvents,
  tmsWrites,
  type DbClient,
} from "@/db";
import {
  buildOpeningMessage,
  buildReminderMessage,
  decideReminderStep,
  processCustomerTurn,
  type PendingAction,
  type ShipmentSnapshot,
} from "./agent";
import { DEFAULT_BRAND_POLICIES, getDefaultBrandPolicy, type BrandPolicy } from "./brands";
import {
  decryptSecret,
  encryptSecret,
  getTenantHash,
  makeId,
  makeShipmentId,
} from "./crypto";
import { maskPii } from "./pii";
import type { SupportedLanguage } from "./safety";
import {
  TmsClient,
  type PincodeCacheAdapter,
  type TmsNdrEvent,
  type WriteOutboxAdapter,
} from "./tms";

export function createDbOutbox(db: DbClient): WriteOutboxAdapter {
  return {
    async findByKey(idempotencyKey, tenantHash = "default") {
      const rows = await db
        .select()
        .from(tmsWrites)
        .where(
          and(
            eq(tmsWrites.tenantHash, tenantHash),
            eq(tmsWrites.idempotencyKey, idempotencyKey)
          )
        )
        .limit(1);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        idempotencyKey: r.idempotencyKey,
        shipmentId: r.shipmentId,
        tenantHash: r.tenantHash,
        awb: r.awb,
        conversationId: r.conversationId,
        action: r.action,
        endpoint: r.endpoint,
        payload: (r.payloadJson ?? {}) as Record<string, unknown>,
        status: r.status as "PENDING" | "SUCCEEDED" | "FAILED",
        attempts: r.attempts,
        lastHttpStatus: r.lastHttpStatus,
        lastError: r.lastError,
        response: (r.responseJson ?? null) as Record<string, unknown> | null,
      };
    },
    async upsertPending(rec) {
      const tenantHash = rec.tenantHash || "default";
      const shipmentId = rec.shipmentId || makeShipmentId(tenantHash, rec.awb);
      const id = makeId("tw");
      await db
        .insert(tmsWrites)
        .values({
          id,
          idempotencyKey: rec.idempotencyKey,
          shipmentId,
          tenantHash,
          awb: rec.awb,
          conversationId: rec.conversationId ?? null,
          action: rec.action,
          endpoint: rec.endpoint,
          payloadJson: rec.payload,
          status: "PENDING",
          attempts: 0,
        })
        .onConflictDoNothing({ target: [tmsWrites.tenantHash, tmsWrites.idempotencyKey] });

      const found = await this.findByKey(rec.idempotencyKey, tenantHash);
      if (!found) throw new Error("Failed to persist TMS outbox record");
      return found;
    },
    async recordAttempt(
      key,
      attempts,
      status,
      lastHttpStatus,
      lastError,
      response,
      tenantHash = "default"
    ) {
      await db
        .update(tmsWrites)
        .set({
          attempts,
          status,
          lastHttpStatus: lastHttpStatus ?? undefined,
          lastError: lastError ?? null,
          ...(response !== undefined ? { responseJson: response } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(tmsWrites.tenantHash, tenantHash), eq(tmsWrites.idempotencyKey, key)));
    },
  };
}

export function createDbPincodeCache(db: DbClient): PincodeCacheAdapter {
  return {
    async get(pincode) {
      const rows = await db
        .select()
        .from(pincodeCache)
        .where(eq(pincodeCache.pincode, pincode))
        .limit(1);
      const r = rows[0];
      if (!r) return null;
      if (Date.now() - new Date(r.checkedAt).getTime() > 7 * 24 * 60 * 60 * 1000) {
        return null;
      }
      return {
        pincode: r.pincode,
        serviceable: r.serviceable,
        city: r.city,
        state: r.state,
        raw: (r.rawJson ?? {}) as Record<string, unknown>,
      };
    },
    async set(result) {
      await db
        .insert(pincodeCache)
        .values({
          pincode: result.pincode,
          serviceable: result.serviceable,
          city: result.city ?? null,
          state: result.state ?? null,
          rawJson: result.raw,
          checkedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: pincodeCache.pincode,
          set: {
            serviceable: result.serviceable,
            city: result.city ?? null,
            state: result.state ?? null,
            rawJson: result.raw,
            checkedAt: new Date(),
          },
        });
    },
  };
}

export function createServerTmsClient(apiKey: string, db = getDb()): TmsClient {
  return new TmsClient({
    apiKey,
    outbox: createDbOutbox(db),
    pincodeCache: createDbPincodeCache(db),
  });
}

export async function getBrandPolicy(brand: string, db = getDb()): Promise<BrandPolicy> {
  const rows = await db
    .select()
    .from(brandConfigs)
    .where(eq(brandConfigs.brand, brand))
    .limit(1);
  if (!rows[0]) return getDefaultBrandPolicy(brand);
  const r = rows[0];
  return {
    brand: r.brand,
    tone: r.tone as BrandPolicy["tone"],
    allowedActions: r.allowedActions,
    languages: r.languages as SupportedLanguage[],
    allowPrepaid: r.allowPrepaid,
    maxReattemptDays: r.maxReattemptDays,
  };
}

export async function ensureBrandDefaults(db = getDb()): Promise<void> {
  for (const policy of DEFAULT_BRAND_POLICIES) {
    await db
      .insert(brandConfigs)
      .values({
        brand: policy.brand,
        tone: policy.tone,
        allowedActions: policy.allowedActions,
        languages: policy.languages,
        allowPrepaid: policy.allowPrepaid,
        maxReattemptDays: policy.maxReattemptDays,
      })
      .onConflictDoNothing({ target: brandConfigs.brand });
  }
}

export async function upsertShipmentFromNdr(
  ndr: TmsNdrEvent,
  source: "ops" | "eval" | "webhook",
  db = getDb(),
  tenantApiKey?: string | null
): Promise<ShipmentSnapshot & { id: string; tenantHash: string }> {
  const tenantHash = getTenantHash(tenantApiKey ?? process.env.TMS_API_KEY);
  const id = makeShipmentId(tenantHash, ndr.awb);
  const attemptedAt = ndr.attempted_at ? new Date(ndr.attempted_at) : null;

  await db
    .insert(shipments)
    .values({
      id,
      tenantHash,
      awb: ndr.awb,
      ndrId: ndr.ndr_id,
      brand: ndr.brand,
      reasonCode: ndr.reason_code,
      courierRemark: ndr.courier_remark ?? null,
      attemptNo: ndr.attempt_no ?? 1,
      attemptedAt: attemptedAt && !Number.isNaN(attemptedAt.getTime()) ? attemptedAt : null,
      paymentMode: ndr.payment_mode || "COD",
      codAmount: Number(ndr.cod_amount ?? 0),
      customerName: ndr.customer.name,
      customerPhone: ndr.customer.phone,
      preferredLanguage: ndr.customer.preferred_language ?? null,
      addressLine1: ndr.address.line1,
      addressCity: ndr.address.city,
      addressPincode: ndr.address.pincode,
      itemsJson: ndr.items ?? [],
      tmsStatus: "open",
      optedOut: false,
      source,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: shipments.id,
      set: {
        ndrId: ndr.ndr_id,
        brand: ndr.brand,
        reasonCode: ndr.reason_code,
        courierRemark: ndr.courier_remark ?? null,
        attemptNo: ndr.attempt_no ?? 1,
        codAmount: Number(ndr.cod_amount ?? 0),
        customerName: ndr.customer.name,
        customerPhone: ndr.customer.phone,
        preferredLanguage: ndr.customer.preferred_language ?? null,
        addressLine1: ndr.address.line1,
        addressCity: ndr.address.city,
        addressPincode: ndr.address.pincode,
        updatedAt: new Date(),
      },
    });

  const rows = await db.select().from(shipments).where(eq(shipments.id, id)).limit(1);
  const s = rows[0];
  return {
    id: s.id,
    tenantHash: s.tenantHash,
    awb: s.awb,
    ndrId: s.ndrId,
    brand: s.brand,
    reasonCode: s.reasonCode,
    courierRemark: s.courierRemark,
    attemptNo: s.attemptNo,
    paymentMode: s.paymentMode,
    codAmount: s.codAmount,
    customerName: s.customerName,
    customerPhone: s.customerPhone,
    preferredLanguage: s.preferredLanguage,
    addressLine1: s.addressLine1,
    addressCity: s.addressCity,
    addressPincode: s.addressPincode,
    optedOut: s.optedOut,
  };
}

export async function startConversationForShipment(params: {
  shipment: ShipmentSnapshot & { id: string; tenantHash: string };
  source: "ops" | "eval";
  tmsApiKey?: string;
  db?: DbClient;
}): Promise<{ conversationId: string; openingText: string; language: SupportedLanguage }> {
  const db = params.db ?? getDb();
  const conversationId = makeId("conv");
  const opening = buildOpeningMessage(params.shipment);

  await db.insert(conversations).values({
    id: conversationId,
    shipmentId: params.shipment.id,
    tenantHash: params.shipment.tenantHash,
    awb: params.shipment.awb,
    source: params.source,
    language: opening.language,
    state: params.shipment.optedOut ? "OPTED_OUT" : "OPEN",
    tmsApiKeyEnc: params.tmsApiKey ? encryptSecret(params.tmsApiKey) : null,
  });

  if (!params.shipment.optedOut) {
    const maskedOpening = maskPii(opening.text, {
      customerName: params.shipment.customerName,
      customerPhone: params.shipment.customerPhone,
      addressLine1: params.shipment.addressLine1,
    }).masked;

    await db.insert(messages).values({
      id: makeId("msg"),
      conversationId,
      sender: "agent",
      text: opening.text,
      maskedText: maskedOpening,
      provider: "deterministic",
    });
  }

  await db.insert(timelineEvents).values({
    id: makeId("evt"),
    shipmentId: params.shipment.id,
    tenantHash: params.shipment.tenantHash,
    awb: params.shipment.awb,
    conversationId,
    eventType: "conversation_started",
    summary: `Started ${params.source} NDR rescue chat (${params.shipment.reasonCode}, lang=${opening.language})`,
    metadataJson: { source: params.source, language: opening.language, reasonCode: params.shipment.reasonCode },
  });

  return { conversationId, openingText: opening.text, language: opening.language };
}

export async function handleIncomingCustomerMessage(params: {
  conversationId: string;
  text: string;
  db?: DbClient;
}): Promise<{ messages: Array<{ text: string }>; state: string; outcomeAction: string | null }> {
  const db = params.db ?? getDb();
  const convRows = await db
    .select()
    .from(conversations)
    .where(eq(conversations.id, params.conversationId))
    .limit(1);
  const conv = convRows[0];
  if (!conv) {
    throw new Error("CONVERSATION_NOT_FOUND");
  }

  const shipRows = await db
    .select()
    .from(shipments)
    .where(eq(shipments.id, conv.shipmentId))
    .limit(1);
  const s = shipRows[0];
  if (!s) {
    throw new Error("SHIPMENT_NOT_FOUND");
  }

  const historyRows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conv.id))
    .orderBy(messages.createdAt);

  const apiKey = conv.tmsApiKeyEnc
    ? decryptSecret(conv.tmsApiKeyEnc)
    : process.env.TMS_API_KEY || "";

  if (!apiKey) {
    throw new Error("No TMS API key available for conversation");
  }

  const tms = createServerTmsClient(apiKey, db);
  const brandPolicy = await getBrandPolicy(s.brand, db);

  const turn = await processCustomerTurn({
    shipment: {
      awb: s.awb,
      ndrId: s.ndrId,
      brand: s.brand,
      reasonCode: s.reasonCode,
      courierRemark: s.courierRemark,
      attemptNo: s.attemptNo,
      paymentMode: s.paymentMode,
      codAmount: s.codAmount,
      customerName: s.customerName,
      customerPhone: s.customerPhone,
      preferredLanguage: s.preferredLanguage,
      addressLine1: s.addressLine1,
      addressCity: s.addressCity,
      addressPincode: s.addressPincode,
      optedOut: s.optedOut,
    },
    conversation: {
      id: conv.id,
      awb: conv.awb,
      language: conv.language as SupportedLanguage,
      state: conv.state,
      outcomeAction: conv.outcomeAction,
      pendingAction: (conv.pendingActionJson ?? null) as PendingAction | null,
      humanTakeover: conv.humanTakeover,
      reminderSentAt: conv.reminderSentAt,
    },
    history: historyRows.map((m) => ({ sender: m.sender, text: m.text })),
    customerText: params.text,
    brandPolicy,
    tms,
  });

  const baseMs = Date.now();
  const replyRows = turn.replies.map((text, i) => ({
    id: makeId("msg"),
    conversationId: conv.id,
    sender: "agent" as const,
    text,
    maskedText: turn.maskedReplies[i] ?? null,
    provider: turn.provider,
    createdAt: new Date(baseMs + i + 1),
  }));
  await db.insert(messages).values([
    {
      id: makeId("msg"),
      conversationId: conv.id,
      sender: "customer",
      text: params.text,
      maskedText: turn.maskedCustomerText,
      provider: "customer",
      createdAt: new Date(baseMs),
    },
    ...replyRows,
  ]);

  if (turn.timelineEvents.length > 0) {
    await db.insert(timelineEvents).values(
      turn.timelineEvents.map((evt) => ({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: conv.id,
        eventType: evt.eventType,
        summary: evt.summary,
        metadataJson: evt.metadata ?? {},
      }))
    );
  }

  if (turn.optedOutShipment) {
    await db
      .update(shipments)
      .set({
        optedOut: true,
        tmsStatus: turn.optOutWriteFailed ? "open" : "closed",
        updatedAt: new Date(),
      })
      .where(eq(shipments.id, s.id));
  } else if (turn.resolved && turn.nextOutcomeAction && turn.nextOutcomeAction !== "close_politely") {
    await db
      .update(shipments)
      .set({ tmsStatus: "closed", updatedAt: new Date() })
      .where(eq(shipments.id, s.id));
  }

  await db
    .update(conversations)
    .set({
      language: turn.nextLanguage,
      state: turn.nextState,
      outcomeAction: turn.nextOutcomeAction,
      pendingActionJson: turn.nextPendingAction,
      humanTakeover: turn.optOutWriteFailed ? true : conv.humanTakeover,
      resolvedAt: turn.resolved ? conv.resolvedAt ?? new Date() : conv.resolvedAt,
      totalInputTokens: conv.totalInputTokens + turn.inputTokens,
      totalOutputTokens: conv.totalOutputTokens + turn.outputTokens,
      estimatedCostInr: Number((conv.estimatedCostInr + turn.estimatedCostInr).toFixed(6)),
      updatedAt: new Date(),
    })
    .where(eq(conversations.id, conv.id));

  return {
    messages: turn.replies.map((text) => ({ text })),
    state: turn.nextState,
    outcomeAction: turn.nextOutcomeAction,
  };
}

export async function runReminderSweep(params?: {
  minAgeMinutes?: number;
  conversationId?: string;
  db?: DbClient;
}): Promise<{ reminded: number; handedOff: number }> {
  const db = params?.db ?? getDb();
  const minAgeMs = (params?.minAgeMinutes ?? 30) * 60 * 1000;
  const cutoff = new Date(Date.now() - minAgeMs);

  const openConvs = params?.conversationId
    ? await db
        .select()
        .from(conversations)
        .where(eq(conversations.id, params.conversationId))
    : await db
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.state, "OPEN"),
            eq(conversations.humanTakeover, false),
            lte(conversations.updatedAt, cutoff)
          )
        )
        .orderBy(desc(conversations.updatedAt))
        .limit(50);

  let reminded = 0;
  let handedOff = 0;

  for (const conv of openConvs) {
    if (conv.state !== "OPEN" || conv.humanTakeover) continue;

    const shipRows = await db
      .select()
      .from(shipments)
      .where(eq(shipments.id, conv.shipmentId))
      .limit(1);
    const s = shipRows[0];
    if (!s || s.optedOut) continue;

    const customerMsgs = await db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.sender, "customer")))
      .limit(1);

    const decision = decideReminderStep({
      state: conv.state,
      humanTakeover: conv.humanTakeover,
      optedOut: s.optedOut,
      reminderSentAt: conv.reminderSentAt,
      hasCustomerReply: customerMsgs.length > 0,
      allowRepliedOverride: Boolean(params?.conversationId),
    });
    if (decision === "skip") continue;

    if (decision === "remind") {
      const reminderText = buildReminderMessage(conv.language as SupportedLanguage, s.brand);
      await db.insert(messages).values({
        id: makeId("msg"),
        conversationId: conv.id,
        sender: "agent",
        text: reminderText,
        maskedText: reminderText,
        provider: "deterministic",
      });
      await db
        .update(conversations)
        .set({ reminderSentAt: new Date(), updatedAt: new Date() })
        .where(eq(conversations.id, conv.id));
      await db.insert(timelineEvents).values({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: conv.id,
        eventType: "reminder_sent",
        summary: "Sent 1 and only follow-up reminder (no customer reply)",
      });
      reminded++;
    } else {
      await db
        .update(conversations)
        .set({
          state: "HANDOFF",
          outcomeAction: "no_reply",
          humanTakeover: true,
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, conv.id));
      await db.insert(timelineEvents).values({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: conv.id,
        eventType: "no_reply_handoff",
        summary: "Still no reply after 1 reminder — handed to ops desk (voice rescue eligible)",
      });
      handedOff++;
    }
  }

  return { reminded, handedOff };
}

export async function syncOpenNdrsFromTms(params?: {
  limit?: number;
  maxPages?: number;
  db?: DbClient;
}): Promise<{ fetched: number; created: number }> {
  const db = params?.db ?? getDb();
  const apiKey = process.env.TMS_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("TMS_API_KEY is not configured");
  }
  const tms = createServerTmsClient(apiKey, db);
  const events = await tms.listAllNdrs("open", params?.maxPages ?? 2);
  const slice = params?.limit ? events.slice(0, params.limit) : events;

  let created = 0;
  for (const ndr of slice) {
    const shipment = await upsertShipmentFromNdr(ndr, "ops", db, apiKey);
    const existingConv = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.shipmentId, shipment.id), eq(conversations.source, "ops")))
      .limit(1);

    if (existingConv.length === 0) {
      await startConversationForShipment({ shipment, source: "ops", db });
      created++;
    }
  }
  return { fetched: slice.length, created };
}

export async function getLiveMetrics(sourceFilter?: string, db = getDb()) {
  const allConvs =
    sourceFilter === "ops" || sourceFilter === "eval"
      ? await db.select().from(conversations).where(eq(conversations.source, sourceFilter))
      : await db.select().from(conversations);

  const contacted = allConvs.length;
  const resolved = allConvs.filter((c) =>
    ["RESOLVED", "RTO_CONFIRMED", "OPTED_OUT", "CLOSED_POLITELY"].includes(c.state)
  ).length;
  const rescued = allConvs.filter((c) =>
    ["reattempt", "address_update", "prepaid"].includes(c.outcomeAction || "")
  ).length;
  const rtoConfirmed = allConvs.filter((c) => c.outcomeAction === "rto").length;
  const optedOut = allConvs.filter((c) => c.outcomeAction === "opt_out").length;
  const needsHuman = allConvs.filter((c) => c.state === "HANDOFF" || c.humanTakeover).length;

  const durationsMinutes = allConvs
    .filter((c) => c.resolvedAt)
    .map((c) => (new Date(c.resolvedAt!).getTime() - new Date(c.createdAt).getTime()) / 60_000)
    .filter((d) => d >= 0)
    .sort((a, b) => a - b);

  const medianTtrMinutes =
    durationsMinutes.length === 0
      ? null
      : durationsMinutes.length % 2 === 1
        ? durationsMinutes[Math.floor(durationsMinutes.length / 2)]
        : (durationsMinutes[durationsMinutes.length / 2 - 1] +
            durationsMinutes[durationsMinutes.length / 2]) /
          2;

  const totalCostInr = allConvs.reduce((acc, c) => acc + Number(c.estimatedCostInr || 0), 0);
  const costPerRescuedInr = rescued > 0 ? totalCostInr / rescued : 0;

  return {
    contacted,
    resolved,
    rescued,
    rescuedPct: contacted > 0 ? Number(((rescued / contacted) * 100).toFixed(1)) : 0,
    rtoConfirmed,
    optedOut,
    needsHuman,
    medianTtrMinutes: medianTtrMinutes !== null ? Number(medianTtrMinutes.toFixed(1)) : null,
    totalCostInr: Number(totalCostInr.toFixed(4)),
    costPerRescuedInr: Number(costPerRescuedInr.toFixed(4)),
    estimatedWhatsAppFeePerConvInr: 0.14,
  };
}

export async function spawnSandboxNdrForOps(params: {
  reason_code: string;
  language?: string;
  customer_name?: string;
}): Promise<{ awb?: string; conversationId?: string; created?: Record<string, unknown> }> {
  const apiKey = process.env.TMS_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("TMS_API_KEY not configured");
  }
  const tms = createServerTmsClient(apiKey);
  const created = await tms.createSandboxNdr(params);
  const awb =
    typeof created.awb === "string"
      ? created.awb
      : typeof (created.ndr as Record<string, unknown> | undefined)?.awb === "string"
        ? String((created.ndr as Record<string, unknown>).awb)
        : null;

  if (!awb) return { created };

  const ndr = (await tms.getNdrByAwb(awb)) ?? (created as unknown as TmsNdrEvent);
  const shipment = await upsertShipmentFromNdr(ndr, "ops", undefined, apiKey);
  const started = await startConversationForShipment({ shipment, source: "ops" });
  return { awb: shipment.awb, conversationId: started.conversationId };
}
