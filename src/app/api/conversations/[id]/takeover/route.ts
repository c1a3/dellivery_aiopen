import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { conversations, getDb, timelineEvents } from "@/db";
import { makeId } from "@/lib/crypto";

const BodySchema = z.object({
  enabled: z.boolean(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { enabled } = BodySchema.parse(await req.json());
    const db = getDb();

    const [conv] = await db
      .select({
        id: conversations.id,
        shipmentId: conversations.shipmentId,
        tenantHash: conversations.tenantHash,
        awb: conversations.awb,
        state: conversations.state,
      })
      .from(conversations)
      .where(eq(conversations.id, id))
      .limit(1);
    if (!conv) {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    if (conv.state === "OPTED_OUT") {
      return NextResponse.json(
        { error: "Cannot change takeover state on an opted-out conversation." },
        { status: 403 }
      );
    }

    await db
      .update(conversations)
      .set({ humanTakeover: enabled, updatedAt: new Date() })
      .where(eq(conversations.id, id));

    await db.insert(timelineEvents).values({
      id: makeId("evt"),
      shipmentId: conv.shipmentId,
      tenantHash: conv.tenantHash,
      awb: conv.awb,
      conversationId: id,
      eventType: enabled ? "human_takeover_enabled" : "human_takeover_released",
      summary: enabled
        ? "Human agent took over conversation (AI paused)"
        : "Released conversation back to AI agent",
    });

    return NextResponse.json({ ok: true, humanTakeover: enabled });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }
}
