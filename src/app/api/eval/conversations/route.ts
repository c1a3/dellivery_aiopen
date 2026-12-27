import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { areEvalHooksEnabled } from "@/lib/auth";
import {
  createServerTmsClient,
  startConversationForShipment,
  upsertShipmentFromNdr,
} from "@/lib/service";

export const maxDuration = 60;

const StartEvalSchema = z.object({
  awb: z.string().min(1),
  tms_api_key: z.string().min(1),
});

// Exact automated grading hook specified in the problem statement:
// POST /api/eval/conversations { "awb", "tms_api_key" }
// Returns { "conversation_id", "messages": [{ "text" }] }
export async function POST(req: NextRequest) {
  if (!areEvalHooksEnabled()) {
    return NextResponse.json({ error: "Eval hooks are disabled" }, { status: 404 });
  }

  let body: z.infer<typeof StartEvalSchema>;
  try {
    body = StartEvalSchema.parse(await req.json());
  } catch (err) {
    return NextResponse.json(
      { error: "Invalid payload", detail: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }

  try {
    const tms = createServerTmsClient(body.tms_api_key);
    const ndr = await tms.getNdrByAwb(body.awb);
    if (!ndr) {
      return NextResponse.json(
        { error: `NDR not found in TMS for AWB ${body.awb}` },
        { status: 404 }
      );
    }

    const shipment = await upsertShipmentFromNdr(ndr, "eval", undefined, body.tms_api_key);
    const started = await startConversationForShipment({
      shipment,
      source: "eval",
      tmsApiKey: body.tms_api_key,
    });

    return NextResponse.json({
      conversation_id: started.conversationId,
      messages: shipment.optedOut ? [] : [{ text: started.openingText }],
    });
  } catch (err) {
    console.error("[eval/conversations]", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { error: "Failed to initialize eval conversation" },
      { status: 500 }
    );
  }
}
