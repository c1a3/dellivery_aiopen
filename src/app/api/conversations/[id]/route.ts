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

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = getDb();

    // Explicit select so encrypted tmsApiKeyEnc is NEVER serialized to the client.
    const convRows = await db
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

    const conv = convRows[0];
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const [shipRows, msgRows, evtRows, writeRows] = await Promise.all([
      db.select().from(shipments).where(eq(shipments.id, conv.shipmentId)).limit(1),
      db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, id))
        .orderBy(messages.createdAt),
      db
        .select()
        .from(timelineEvents)
        .where(eq(timelineEvents.shipmentId, conv.shipmentId))
        .orderBy(desc(timelineEvents.createdAt)),
      db
        .select()
        .from(tmsWrites)
        .where(eq(tmsWrites.shipmentId, conv.shipmentId))
        .orderBy(desc(tmsWrites.createdAt)),
    ]);

    const s = shipRows[0];
    return NextResponse.json({
      conversation: conv,
      shipment: s
        ? {
            awb: s.awb,
            ndrId: s.ndrId,
            brand: s.brand,
            reasonCode: s.reasonCode,
            courierRemark: s.courierRemark,
            attemptNo: s.attemptNo,
            attemptedAt: s.attemptedAt,
            paymentMode: s.paymentMode,
            codAmount: s.codAmount,
            customerName: s.customerName,
            customerPhoneMasked:
              s.customerPhone.length >= 4
                ? `${"•".repeat(Math.max(s.customerPhone.length - 4, 4))}${s.customerPhone.slice(-4)}`
                : "••••",
            preferredLanguage: s.preferredLanguage,
            addressLine1: s.addressLine1,
            addressCity: s.addressCity,
            addressPincode: s.addressPincode,
            itemsJson: s.itemsJson,
            tmsStatus: s.tmsStatus,
            optedOut: s.optedOut,
          }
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
