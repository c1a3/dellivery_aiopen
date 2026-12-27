import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import { spawnSandboxNdrForOps } from "@/lib/service";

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
  try {
    const body = BodySchema.parse(await req.json());
    const result = await spawnSandboxNdrForOps(body);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.includes("TMS_API_KEY") ? 500 : err instanceof z.ZodError ? 400 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
