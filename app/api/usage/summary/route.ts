import { NextResponse } from "next/server";
import { summarizeUsage, type UsageRangeDays } from "@/lib/usage-summary";

export const dynamic = "force-dynamic";

const RANGES = new Set<number>([1, 7, 30, 90]);

/** GET /api/usage/summary?days=7&project=<cwd> → 全量用量汇总。 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const rawDays = Number(url.searchParams.get("days") ?? "7");
    const days = (RANGES.has(rawDays) ? rawDays : 7) as UsageRangeDays;
    const project = url.searchParams.get("project") || undefined;
    return NextResponse.json(await summarizeUsage({ days, project }));
  } catch (error) {
    console.error("[usage/summary]", error);
    return NextResponse.json({ error: "usage summary failed" }, { status: 500 });
  }
}
