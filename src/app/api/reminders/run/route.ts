import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import { runReminderSweep } from "@/lib/service";

export const maxDuration = 60;

const BodySchema = z.object({
  minAgeMinutes: z.number().int().min(0).max(10080).optional(),
});

export async function POST(req: NextRequest) {
  if (!isAuthorizedSyncRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const raw = await req.json().catch(() => ({}));
    const body = BodySchema.parse(raw);
    const res = await runReminderSweep({ minAgeMinutes: body.minAgeMinutes ?? 30 });
    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    const status = err instanceof z.ZodError ? 400 : 500;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status }
    );
  }
}
