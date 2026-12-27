"use server";

import { z } from "zod";
import { brandConfigs, getDb } from "@/db";
import {
  runReminderSweep,
  spawnSandboxNdrForOps,
  syncOpenNdrsFromTms,
} from "@/lib/service";

const SpawnSchema = z.object({
  reason_code: z.enum([
    "CUSTOMER_NOT_REACHABLE",
    "ADDRESS_ISSUE",
    "FUTURE_DELIVERY_REQUESTED",
    "CUSTOMER_REFUSED",
    "COD_NOT_READY",
  ]),
  language: z.enum(["en", "hi", "ta"]).optional(),
});

const BrandUpdateSchema = z.object({
  brand: z.string().min(1),
  tone: z.enum(["warm_concise", "formal", "friendly_casual"]),
  allowedActions: z.array(z.string()),
  languages: z.array(z.enum(["en", "hinglish", "hi", "ta"])),
  allowPrepaid: z.boolean(),
  maxReattemptDays: z.number().int().min(1).max(3),
});

export async function syncTmsAction(): Promise<{
  ok: boolean;
  fetched?: number;
  created?: number;
  error?: string;
}> {
  try {
    return { ok: true, ...(await syncOpenNdrsFromTms({ limit: 15, maxPages: 1 })) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Sync failed" };
  }
}

export async function runRemindersAction(): Promise<{
  ok: boolean;
  reminded?: number;
  handedOff?: number;
  error?: string;
}> {
  try {
    return { ok: true, ...(await runReminderSweep({ minAgeMinutes: 0 })) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Reminder sweep failed" };
  }
}

export async function spawnSandboxNdrAction(params: {
  reason_code: string;
  language: string;
}): Promise<{ ok: boolean; awb?: string; conversationId?: string; error?: string }> {
  try {
    const parsed = SpawnSchema.parse(params);
    return { ok: true, ...(await spawnSandboxNdrForOps(parsed)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Spawn failed" };
  }
}

export async function updateBrandPolicyAction(
  input: z.infer<typeof BrandUpdateSchema>
): Promise<{ ok: boolean; error?: string }> {
  try {
    const body = BrandUpdateSchema.parse(input);
    const db = getDb();
    await db
      .insert(brandConfigs)
      .values({ ...body, updatedAt: new Date() })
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
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Save failed" };
  }
}
