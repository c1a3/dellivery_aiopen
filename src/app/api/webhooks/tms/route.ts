import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { conversations, getDb, timelineEvents } from "@/db";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import { makeId } from "@/lib/crypto";
import { startConversationForShipment, upsertShipmentFromNdr } from "@/lib/service";
import type { TmsNdrEvent } from "@/lib/tms";

export const maxDuration = 60;

// Best-effort webhook receiver for ndr.created events (always paired with polling).
export async function POST(req: NextRequest) {
  if (!isAuthorizedSyncRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const body = (await req.json()) as { event?: string; data?: TmsNdrEvent } & Partial<TmsNdrEvent>;
    const ndr = (body.data ?? body) as TmsNdrEvent;
    if (!ndr?.awb || !ndr?.reason_code || !ndr?.customer || !ndr?.address) {
      return NextResponse.json({ error: "Invalid NDR webhook payload" }, { status: 400 });
    }

    const db = getDb();
    const shipment = await upsertShipmentFromNdr(ndr, "webhook", db);

    const existing = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.shipmentId, shipment.id), eq(conversations.source, "ops")))
      .limit(1);

    let conversationId = existing[0]?.id;
    if (!conversationId) {
      const started = await startConversationForShipment({ shipment, source: "ops", db });
      conversationId = started.conversationId;
    }

    await db.insert(timelineEvents).values({
      id: makeId("evt"),
      shipmentId: shipment.id,
      tenantHash: shipment.tenantHash,
      awb: shipment.awb,
      conversationId,
      eventType: "webhook_received",
      summary: `Ingested ${body.event || "ndr.created"} webhook`,
    });

    return NextResponse.json({ ok: true, awb: shipment.awb, conversationId });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
