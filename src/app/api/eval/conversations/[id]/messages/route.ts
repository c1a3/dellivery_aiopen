import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { areEvalHooksEnabled } from "@/lib/auth";
import { handleIncomingCustomerMessage } from "@/lib/service";

export const maxDuration = 60;

const MessageSchema = z.object({
  text: z.string(),
});

// Exact automated grading hook specified in the problem statement:
// POST /api/eval/conversations/{id}/messages { "text" }
// Returns { "messages": [{ "text" }] } AFTER any TMS write-back completes.
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  if (!areEvalHooksEnabled()) {
    return NextResponse.json({ error: "Eval hooks are disabled" }, { status: 404 });
  }

  const { id } = await context.params;
  let body: z.infer<typeof MessageSchema>;
  try {
    body = MessageSchema.parse(await req.json());
  } catch (err) {
    return NextResponse.json(
      { error: "Invalid payload", detail: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }

  try {
    const result = await handleIncomingCustomerMessage({
      conversationId: id,
      text: body.text,
    });
    return NextResponse.json({ messages: result.messages });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "CONVERSATION_NOT_FOUND") {
      return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
    }
    console.error("[eval/messages]", msg);
    return NextResponse.json({ error: "Failed to process message" }, { status: 500 });
  }
}
