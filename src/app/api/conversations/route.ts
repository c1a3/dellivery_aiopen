import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, ilike, ne, or } from "drizzle-orm";
import { conversations, getDb, shipments } from "@/db";
import { maskPhoneDisplay } from "@/lib/pii";

export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const { searchParams } = new URL(req.url);
    const state = searchParams.get("state");
    const reason = searchParams.get("reason");
    const brand = searchParams.get("brand");
    const language = searchParams.get("language");
    const source = searchParams.get("source");
    const search = searchParams.get("q")?.trim();

    const conditions = [];
    if (state === "OPEN") {
      conditions.push(eq(conversations.state, "OPEN"), eq(conversations.humanTakeover, false));
    } else if (state === "HANDOFF") {
      conditions.push(
        or(
          eq(conversations.state, "HANDOFF"),
          and(eq(conversations.humanTakeover, true), ne(conversations.state, "OPTED_OUT"))
        )!
      );
    } else if (state && state !== "all") {
      conditions.push(eq(conversations.state, state));
    }
    if (language && language !== "all") conditions.push(eq(conversations.language, language));
    if (source === "ops" || source === "eval") conditions.push(eq(conversations.source, source));
    if (reason && reason !== "all") conditions.push(eq(shipments.reasonCode, reason));
    if (brand && brand !== "all") conditions.push(eq(shipments.brand, brand));
    if (search) {
      const pattern = `%${search}%`;
      conditions.push(
        or(
          ilike(conversations.awb, pattern),
          ilike(shipments.brand, pattern),
          ilike(shipments.addressCity, pattern),
          ilike(shipments.customerName, pattern)
        )!
      );
    }

    const rows = await db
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

    const sanitized = rows.map(({ customerPhone, ...r }) => ({
      ...r,
      customerPhoneMasked: maskPhoneDisplay(customerPhone),
    }));

    return NextResponse.json({ conversations: sanitized });
  } catch (err) {
    console.error("[api/conversations]", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Failed to load conversations" }, { status: 500 });
  }
}
