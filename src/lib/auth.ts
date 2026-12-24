import { NextRequest } from "next/server";

export function isAuthorizedSyncRequest(req: NextRequest): boolean {
  const secret = process.env.APP_SYNC_SECRET?.trim();
  if (!secret) return true;

  const auth = req.headers.get("authorization");
  if (auth === `Bearer ${secret}`) return true;
  if (req.headers.get("x-sync-secret") === secret) return true;

  // Allow interactive clicks from the Ops Console on the same origin.
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function areEvalHooksEnabled(): boolean {
  return process.env.ENABLE_EVAL_HOOKS === "true";
}
