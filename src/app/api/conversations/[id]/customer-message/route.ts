import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleIncomingCustomerMessage } from "@/lib/service";

export const maxDuration = 60;

const BodySchema = z.object({
  text: z.string().min(1),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = BodySchema.parse(await req.json());
    const result = await handleIncomingCustomerMessage({
      conversationId: id,
      text: body.text,
    });
    return NextResponse.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "CONVERSATION_NOT_FOUND") {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
