import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json({
    ok: true,
    service: "dellivery-ndr-rescue",
    evalHooksEnabled: process.env.ENABLE_EVAL_HOOKS === "true",
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL),
    hasTmsKey: Boolean(process.env.TMS_API_KEY?.trim()),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
    hasGroqKey: Boolean(process.env.GROQ_API_KEY?.trim()),
    hasEncryptionSecret: Boolean(
      process.env.APP_ENCRYPTION_KEY?.trim() || process.env.APP_SYNC_SECRET?.trim()
    ),
    timestamp: new Date().toISOString(),
  });
}
