import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedSyncRequest } from "@/lib/auth";
import { syncOpenNdrsFromTms } from "@/lib/service";

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  if (!isAuthorizedSyncRequest(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = (await req.json().catch(() => ({}))) as {
      limit?: number;
      maxPages?: number;
    };
    const result = await syncOpenNdrsFromTms({
      limit: body.limit ?? 20,
      maxPages: body.maxPages ?? 1,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
