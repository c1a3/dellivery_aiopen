import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { conversations, getDb, shipments, timelineEvents } from "@/db";
import { decryptSecret, makeId } from "@/lib/crypto";
import { validateReattemptDate } from "@/lib/dates";
import { createServerTmsClient, runReminderSweep } from "@/lib/service";

export const maxDuration = 60;

const ActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("remind") }),
  z.object({ type: z.literal("voice_rescue"), note: z.string().optional() }),
  z.object({
    type: z.literal("reattempt"),
    date: z.string(),
    slot: z.enum(["morning", "afternoon", "evening"]),
    note: z.string().optional(),
  }),
  z.object({
    type: z.literal("prepaid"),
  }),
  z.object({
    type: z.literal("rto"),
    reason: z.string().min(1),
  }),
  z.object({
    type: z.literal("opt-out"),
  }),
]);

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const action = ActionSchema.parse(await req.json());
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
    if (!s) {
      return NextResponse.json({ error: "Shipment not found" }, { status: 404 });
    }

    if (action.type === "remind") {
      const res = await runReminderSweep({ conversationId: id, minAgeMinutes: 0, db });
      return NextResponse.json({ ok: true, ...res });
    }

    if (action.type === "voice_rescue") {
      if (s.optedOut || conv.state === "OPTED_OUT") {
        return NextResponse.json(
          { error: "Cannot place voice rescue call for an opted-out customer." },
          { status: 403 }
        );
      }
      await db
        .update(conversations)
        .set({ voiceRescueTriggeredAt: new Date(), updatedAt: new Date() })
        .where(eq(conversations.id, id));
      await db.insert(timelineEvents).values({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: id,
        eventType: "voice_rescue_triggered",
        summary: "Browser voice rescue call script triggered for non-responding customer",
        metadataJson: {
          language: conv.language,
          note: action.note ?? "Pilot browser speech synthesis demo (no PSTN call placed)",
        },
      });
      return NextResponse.json({ ok: true });
    }

    const apiKey = conv.tmsApiKeyEnc
      ? decryptSecret(conv.tmsApiKeyEnc)
      : process.env.TMS_API_KEY || "";
    if (!apiKey) {
      return NextResponse.json({ error: "TMS_API_KEY not configured" }, { status: 500 });
    }
    const tms = createServerTmsClient(apiKey, db);

    if (action.type !== "opt-out" && (s.optedOut || conv.state === "OPTED_OUT")) {
      return NextResponse.json(
        { error: "Customer has opted out (STOP). Manual actions are blocked." },
        { status: 403 }
      );
    }

    if (action.type === "reattempt") {
      const valid = validateReattemptDate(action.date);
      if (!valid.ok) {
        return NextResponse.json({ error: valid.reason }, { status: 400 });
      }
      const res = await tms.scheduleReattempt({
        awb: s.awb,
        ndrId: s.ndrId,
        conversationId: id,
        date: action.date,
        slot: action.slot,
        note: action.note || "Manual re-attempt scheduled from Ops Console",
      });
      await db
        .update(conversations)
        .set({
          state: "RESOLVED",
          outcomeAction: "reattempt",
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, id));
      await db
        .update(shipments)
        .set({ tmsStatus: "closed", updatedAt: new Date() })
        .where(eq(shipments.id, s.id));
      await db.insert(timelineEvents).values({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: id,
        eventType: "tms_write_succeeded",
        summary: `Manual ops re-attempt scheduled for ${action.date} (${action.slot})`,
        metadataJson: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action.type === "prepaid") {
      const res = await tms.switchToPrepaid({ awb: s.awb, ndrId: s.ndrId, conversationId: id });
      await db
        .update(conversations)
        .set({
          state: "RESOLVED",
          outcomeAction: "prepaid",
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, id));
      await db
        .update(shipments)
        .set({ tmsStatus: "closed", updatedAt: new Date() })
        .where(eq(shipments.id, s.id));
      await db.insert(timelineEvents).values({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: id,
        eventType: "tms_write_succeeded",
        summary: "Manual ops switch to prepaid link",
        metadataJson: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
      });
      return NextResponse.json({ ok: true, result: res });
    }

    if (action.type === "rto") {
      const res = await tms.confirmRto({
        awb: s.awb,
        ndrId: s.ndrId,
        conversationId: id,
        reason: action.reason,
      });
      await db
        .update(conversations)
        .set({
          state: "RTO_CONFIRMED",
          outcomeAction: "rto",
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, id));
      await db
        .update(shipments)
        .set({ tmsStatus: "closed", updatedAt: new Date() })
        .where(eq(shipments.id, s.id));
      await db.insert(timelineEvents).values({
        id: makeId("evt"),
        shipmentId: s.id,
        tenantHash: s.tenantHash,
        awb: s.awb,
        conversationId: id,
        eventType: "tms_write_succeeded",
        summary: `Manual ops RTO confirmed (${action.reason})`,
        metadataJson: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
      });
      return NextResponse.json({ ok: true, result: res });
    }

    const res = await tms.optOut({ awb: s.awb, ndrId: s.ndrId, conversationId: id });
    await db
      .update(conversations)
      .set({
        state: "OPTED_OUT",
        outcomeAction: "opt_out",
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(conversations.id, id));
    await db
      .update(shipments)
      .set({ optedOut: true, tmsStatus: "closed", updatedAt: new Date() })
      .where(eq(shipments.id, s.id));
    await db.insert(timelineEvents).values({
      id: makeId("evt"),
      shipmentId: s.id,
      tenantHash: s.tenantHash,
      awb: s.awb,
      conversationId: id,
      eventType: "opt_out_executed",
      summary: "Manual ops opt-out applied; future messages locked",
      metadataJson: { idempotencyKey: res.idempotencyKey, deduplicated: res.deduplicated },
    });
    return NextResponse.json({ ok: true, result: res });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }
}
