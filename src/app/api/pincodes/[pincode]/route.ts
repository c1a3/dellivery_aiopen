import { NextRequest, NextResponse } from "next/server";
import { createServerTmsClient } from "@/lib/service";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ pincode: string }> }
) {
  const { pincode } = await context.params;
  const apiKey = process.env.TMS_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "TMS_API_KEY not configured" }, { status: 500 });
  }

  try {
    const tms = createServerTmsClient(apiKey);
    const result = await tms.checkPincode(pincode);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
