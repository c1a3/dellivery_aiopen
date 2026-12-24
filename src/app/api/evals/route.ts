import { NextResponse } from "next/server";
import { desc } from "drizzle-orm";
import { evalRuns, getDb } from "@/db";

export async function GET() {
  try {
    const db = getDb();
    const rows = await db.select().from(evalRuns).orderBy(desc(evalRuns.createdAt)).limit(5);
    return NextResponse.json({ runs: rows });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
