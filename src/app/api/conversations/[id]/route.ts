import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import {
  conversations,
  getDb,
  messages,
  shipments,
  timelineEvents,
  tmsWrites,
} from "@/db";
import { maskPhoneDisplay } from "@/lib/pii";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = getDb();

    // Explicit select excludes tmsApiKeyEnc, raw addressLine1, and raw write payloads.
    const [conv] = await db
      .select({
        id: conversations.id,
        shipmentId: conversations.shipmentId,
        awb: conversations.awb,
        source: conversations.source,
        language: conversations.language,
        state: conversations.state,
        outcomeAction: conversations.outcomeAction,
        pendingActionJson: conversations.pendingActionJson,
        humanTakeover: conversations.humanTakeover,
        reminderSentAt: conversations.reminderSentAt,
        voiceRescueTriggeredAt: conversations.voiceRescueTriggeredAt,
        resolvedAt: conversations.resolvedAt,
        totalInputTokens: conversations.totalInputTokens,
        totalOutputTokens: conversations.totalOutputTokens,
        estimatedCostInr: conversations.estimatedCostInr,
        createdAt: conversations.createdAt,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .where(eq(conversations.id, id))
      .limit(1);

    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const [shipRows, msgRows, evtRows, writeRows] = await Promise.all([
      db
        .select({
          awb: shipments.awb,
          ndrId: shipments.ndrId,
          brand: shipments.brand,
          reasonCode: shipments.reasonCode,
          courierRemark: shipments.courierRemark,
          attemptNo: shipments.attemptNo,
          attemptedAt: shipments.attemptedAt,
          paymentMode: shipments.paymentMode,
          codAmount: shipments.codAmount,
          customerName: shipments.customerName,
          customerPhone: shipments.customerPhone,
          preferredLanguage: shipments.preferredLanguage,
          addressCity: shipments.addressCity,
          addressPincode: shipments.addressPincode,
          itemsJson: shipments.itemsJson,
          tmsStatus: shipments.tmsStatus,
          optedOut: shipments.optedOut,
        })
        .from(shipments)
        .where(eq(shipments.id, conv.shipmentId))
        .limit(1),
      db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(messages.createdAt),
      db
        .select()
        .from(timelineEvents)
        .where(eq(timelineEvents.shipmentId, conv.shipmentId))
        .orderBy(desc(timelineEvents.createdAt)),
      db
        .select({
          id: tmsWrites.id,
          idempotencyKey: tmsWrites.idempotencyKey,
          action: tmsWrites.action,
          endpoint: tmsWrites.endpoint,
          status: tmsWrites.status,
          attempts: tmsWrites.attempts,
          lastHttpStatus: tmsWrites.lastHttpStatus,
          lastError: tmsWrites.lastError,
          updatedAt: tmsWrites.updatedAt,
        })
        .from(tmsWrites)
        .where(eq(tmsWrites.shipmentId, conv.shipmentId))
        .orderBy(desc(tmsWrites.createdAt)),
    ]);

    const s = shipRows[0];
    return NextResponse.json({
      conversation: conv,
      shipment: s
        ? (({ customerPhone, ...rest }) => ({
            ...rest,
            customerPhoneMasked: maskPhoneDisplay(customerPhone),
          }))(s)
        : null,
      messages: msgRows,
      timeline: evtRows,
      tmsWrites: writeRows,
    });
  } catch (err) {
    console.error("[api/conversations/[id]]", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Failed to load conversation detail" }, { status: 500 });
  }
}
