import crypto from "crypto";
import { NextRequest } from "next/server";

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Requires APP_SYNC_SECRET on external sync/reminder/sandbox API routes.
 * UI button clicks invoke Next.js Server Actions directly instead of trusting Origin headers.
 */
export function isAuthorizedSyncRequest(req: NextRequest): boolean {
  const secret = process.env.APP_SYNC_SECRET?.trim();
  if (!secret) {
    return process.env.NODE_ENV !== "production";
  }

  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), secret)) {
    return true;
  }
  const headerSecret = req.headers.get("x-sync-secret")?.trim();
  if (headerSecret && safeEqual(headerSecret, secret)) {
    return true;
  }
  return false;
}

export function areEvalHooksEnabled(): boolean {
  return process.env.ENABLE_EVAL_HOOKS === "true";
}
