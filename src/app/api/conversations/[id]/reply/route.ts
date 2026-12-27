import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { conversations, getDb, messages, shipments, timelineEvents } from "@/db";
import { makeId } from "@/lib/crypto";
import { maskPii } from "@/lib/pii";

const BodySchema = z.object({
  text: z.string().min(1),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { text } = BodySchema.parse(await req.json());
    const db = getDb();

    const [conv] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, id))
      .limit(1);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }

    const [s] = await db
      .select()
      .from(shipments)
      .where(eq(shipments.id, conv.shipmentId))
      .limit(1);
    if (s?.optedOut || conv.state === "OPTED_OUT") {
      return NextResponse.json(
        { error: "Customer has opted out (STOP). Outbound replies are blocked." },
        { status: 403 }
      );
    }

    const masked = maskPii(text, {
      customerName: s?.customerName,
      customerPhone: s?.customerPhone,
      addressLine1: s?.addressLine1,
    }).masked;

    await db.insert(messages).values({
      id: makeId("msg"),
      conversationId: id,
      sender: "ops",
      text,
      maskedText: masked,
      provider: "human",
    });

    // Sending a manual ops reply automatically enables takeover so the AI won't double-reply.
    await db
      .update(conversations)
      .set({ humanTakeover: true, updatedAt: new Date() })
      .where(eq(conversations.id, id));

    await db.insert(timelineEvents).values({
      id: makeId("evt"),
      shipmentId: conv.shipmentId,
      tenantHash: conv.tenantHash,
      awb: conv.awb,
      conversationId: id,
      eventType: "ops_reply_sent",
      summary: "Operations agent sent manual reply",
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }
}
