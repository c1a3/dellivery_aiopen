import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import {
  createServerTmsClient,
  startConversationForShipment,
  upsertShipmentFromNdr,
} from "@/lib/service";
import type { TmsNdrEvent } from "@/lib/tms";

export const maxDuration = 60;

const BodySchema = z.object({
  reason_code: z.enum([
    "CUSTOMER_NOT_REACHABLE",
    "ADDRESS_ISSUE",
    "FUTURE_DELIVERY_REQUESTED",
    "CUSTOMER_REFUSED",
    "COD_NOT_READY",
  ]),
  language: z.enum(["en", "hi", "ta"]).optional(),
  customer_name: z.string().min(1).optional(),
});

export async function POST(req: NextRequest) {
  if (!isAuthorizedSyncRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const apiKey = process.env.TMS_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "TMS_API_KEY not configured" }, { status: 500 });
  }

  try {
    const body = BodySchema.parse(await req.json());
    const tms = createServerTmsClient(apiKey);
    const created = await tms.createSandboxNdr(body);

    const awb =
      typeof created.awb === "string"
        ? created.awb
        : typeof (created.ndr as Record<string, unknown> | undefined)?.awb === "string"
          ? String((created.ndr as Record<string, unknown>).awb)
          : null;

    if (!awb) {
      return NextResponse.json({ ok: true, created });
    }

    const ndr = (await tms.getNdrByAwb(awb)) ?? (created as unknown as TmsNdrEvent);
    const shipment = await upsertShipmentFromNdr(ndr, "ops", undefined, apiKey);
    const started = await startConversationForShipment({ shipment, source: "ops" });

    return NextResponse.json({
      ok: true,
      awb: shipment.awb,
      conversationId: started.conversationId,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
