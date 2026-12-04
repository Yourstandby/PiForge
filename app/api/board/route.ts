import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId } from "../../../lib/api-error.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/** GET /api/board?sessionId=…&since=…&limit=… — 协作黑板的最近一页（面板轮询用）。 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const numeric = (key: string): number | null => {
    const raw = url.searchParams.get(key);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const since = numeric("since");
  const limit = numeric("limit");
  try {
    const page = await getAgentHostClient().call("board.read", {
      sessionId,
      ...(since !== null ? { since } : {}),
      ...(limit !== null ? { limit } : {}),
    });
    return NextResponse.json(page, { headers: { "x-request-id": getRequestId(req) } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/board", method: "GET" });
  }
}
