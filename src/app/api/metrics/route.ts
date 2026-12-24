import { NextRequest, NextResponse } from "next/server";
import { getLiveMetrics } from "@/lib/service";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const source = searchParams.get("source") ?? undefined;
    const metrics = await getLiveMetrics(source);
    return NextResponse.json(metrics);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
