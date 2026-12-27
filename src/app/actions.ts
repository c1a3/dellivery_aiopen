"use server";

import {
  createServerTmsClient,
  runReminderSweep,
  startConversationForShipment,
  syncOpenNdrsFromTms,
  upsertShipmentFromNdr,
} from "@/lib/service";
import type { TmsNdrEvent } from "@/lib/tms";

export async function syncTmsAction(): Promise<{
  ok: boolean;
  fetched?: number;
  created?: number;
  error?: string;
}> {
  try {
    const res = await syncOpenNdrsFromTms({ limit: 15, maxPages: 1 });
    return { ok: true, ...res };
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
    const res = await runReminderSweep({ minAgeMinutes: 0 });
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Reminder sweep failed" };
  }
}

export async function spawnSandboxNdrAction(params: {
  reason_code: string;
  language: string;
}): Promise<{ ok: boolean; awb?: string; conversationId?: string; error?: string }> {
  const apiKey = process.env.TMS_API_KEY?.trim();
  if (!apiKey) return { ok: false, error: "TMS_API_KEY not configured" };

  try {
    const tms = createServerTmsClient(apiKey);
    const created = await tms.createSandboxNdr(params);
    const awb =
      typeof created.awb === "string"
        ? created.awb
        : typeof (created.ndr as Record<string, unknown> | undefined)?.awb === "string"
          ? String((created.ndr as Record<string, unknown>).awb)
          : null;

    if (!awb) return { ok: true };

    const ndr = (await tms.getNdrByAwb(awb)) ?? (created as unknown as TmsNdrEvent);
    const shipment = await upsertShipmentFromNdr(ndr, "ops", undefined, apiKey);
    const started = await startConversationForShipment({ shipment, source: "ops" });
    return { ok: true, awb: shipment.awb, conversationId: started.conversationId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Spawn failed" };
  }
}
