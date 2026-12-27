import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { brandConfigs, getDb } from "@/db";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import { ensureBrandDefaults } from "@/lib/service";

export async function GET() {
  try {
    const db = getDb();
    await ensureBrandDefaults(db);
    const rows = await db.select().from(brandConfigs);
    rows.sort((a, b) => a.brand.localeCompare(b.brand));
    return NextResponse.json({ brands: rows });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

const UpdateBrandSchema = z.object({
  brand: z.string().min(1),
  tone: z.enum(["warm_concise", "formal", "friendly_casual"]),
  allowedActions: z.array(z.string()),
  languages: z.array(z.enum(["en", "hinglish", "hi", "ta"])),
  allowPrepaid: z.boolean(),
  maxReattemptDays: z.number().int().min(1).max(3),
});

export async function PATCH(req: NextRequest) {
  if (!isAuthorizedSyncRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const body = UpdateBrandSchema.parse(await req.json());
    const db = getDb();
    await db
      .insert(brandConfigs)
      .values({
        brand: body.brand,
        tone: body.tone,
        allowedActions: body.allowedActions,
        languages: body.languages,
        allowPrepaid: body.allowPrepaid,
        maxReattemptDays: body.maxReattemptDays,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: brandConfigs.brand,
        set: {
          tone: body.tone,
          allowedActions: body.allowedActions,
          languages: body.languages,
          allowPrepaid: body.allowPrepaid,
          maxReattemptDays: body.maxReattemptDays,
          updatedAt: new Date(),
        },
      });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }
}
