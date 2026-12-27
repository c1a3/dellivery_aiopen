import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import { syncOpenNdrsFromTms } from "@/lib/service";

export const maxDuration = 60;

const BodySchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  maxPages: z.number().int().min(1).max(10).optional(),
});

export async function POST(req: NextRequest) {
  if (!isAuthorizedSyncRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const raw = await req.json().catch(() => ({}));
    const body = BodySchema.parse(raw);
    const result = await syncOpenNdrsFromTms({
      limit: body.limit ?? 20,
      maxPages: body.maxPages ?? 1,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const status = err instanceof z.ZodError ? 400 : 500;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status }
    );
  }
}
