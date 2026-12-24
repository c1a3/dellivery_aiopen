import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json({
    ok: true,
    service: "dellivery-ndr-rescue",
    evalHooksEnabled: process.env.ENABLE_EVAL_HOOKS === "true",
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL),
    hasTmsKey: Boolean(process.env.TMS_API_KEY),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    hasGroqKey: Boolean(process.env.GROQ_API_KEY),
    timestamp: new Date().toISOString(),
  });
}
