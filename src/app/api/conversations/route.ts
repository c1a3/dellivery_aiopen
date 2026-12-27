import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { conversations, getDb, shipments } from "@/db";

export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const { searchParams } = new URL(req.url);
    const state = searchParams.get("state");
    const reason = searchParams.get("reason");
    const brand = searchParams.get("brand");
    const language = searchParams.get("language");
    const source = searchParams.get("source");
    const search = searchParams.get("q")?.trim().toLowerCase();

    const conditions = [];
    if (state && state !== "all") conditions.push(eq(conversations.state, state));
    if (language && language !== "all") conditions.push(eq(conversations.language, language));
    if (source === "ops" || source === "eval") conditions.push(eq(conversations.source, source));
    if (reason && reason !== "all") conditions.push(eq(shipments.reasonCode, reason));
    if (brand && brand !== "all") conditions.push(eq(shipments.brand, brand));

    const query = db
      .select({
        id: conversations.id,
        awb: conversations.awb,
        source: conversations.source,
        language: conversations.language,
        state: conversations.state,
        outcomeAction: conversations.outcomeAction,
        humanTakeover: conversations.humanTakeover,
        reminderSentAt: conversations.reminderSentAt,
        voiceRescueTriggeredAt: conversations.voiceRescueTriggeredAt,
        estimatedCostInr: conversations.estimatedCostInr,
        resolvedAt: conversations.resolvedAt,
        createdAt: conversations.createdAt,
        updatedAt: conversations.updatedAt,
        brand: shipments.brand,
        reasonCode: shipments.reasonCode,
        codAmount: shipments.codAmount,
        attemptNo: shipments.attemptNo,
        customerName: shipments.customerName,
        customerPhone: shipments.customerPhone,
        addressCity: shipments.addressCity,
        addressPincode: shipments.addressPincode,
        optedOut: shipments.optedOut,
        tmsStatus: shipments.tmsStatus,
      })
      .from(conversations)
      .innerJoin(shipments, eq(conversations.shipmentId, shipments.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(conversations.updatedAt))
      .limit(200);

    let rows = await query;

    if (search) {
      rows = rows.filter(
        (r) =>
          r.awb.toLowerCase().includes(search) ||
          r.brand.toLowerCase().includes(search) ||
          r.addressCity.toLowerCase().includes(search) ||
          r.customerName.toLowerCase().includes(search)
      );
    }

    // Mask phone numbers in list payload to limit unnecessary PII exposure.
    const sanitized = rows.map((r) => ({
      ...r,
      customerPhoneMasked:
        r.customerPhone.length >= 4
          ? `${"•".repeat(Math.max(r.customerPhone.length - 4, 4))}${r.customerPhone.slice(-4)}`
          : "••••",
      customerPhone: undefined,
    }));

    return NextResponse.json({ conversations: sanitized });
  } catch (err) {
    console.error("[api/conversations]", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Failed to load conversations" }, { status: 500 });
  }
}
