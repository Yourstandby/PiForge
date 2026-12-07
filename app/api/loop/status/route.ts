import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../../lib/api-error.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/loop/status?cwd=… — 面板的 loop 只读快照（迭代账本 + 每任务最近一轮）。
 *
 * 只读，所以不做 origin 校验（写口才需要，见 /api/loop/decide）。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const cwd = url.searchParams.get("cwd")?.trim() ?? "";
  if (!cwd) return jsonError(req, 400, "cwd is required");
  try {
    const status = await getAgentHostClient().call("loop.status", { cwd });
    return NextResponse.json(status, { headers: { "x-request-id": getRequestId(req) } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/loop/status", method: "GET" });
  }
}
