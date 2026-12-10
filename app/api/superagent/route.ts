import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId } from "../../../lib/api-error.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/superagent — 驻场 Agent 卡片的只读视图。
 *
 * 只做转发，不决定任何排序与文案：顺序与措辞由 Host 的 `cardOf()` 产出，
 * 前端只画。Host 未启用时返回 `{ enabled: false }`，调用方据此不渲染卡片（不是错误态）。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const params = new URL(req.url).searchParams;
    const mode = params.get("mode");
    const paused = params.get("paused");
    const card = await getAgentHostClient().call("superagent.overview", {
      ...(mode === "off" || mode === "observe" || mode === "auto" ? { mode } : {}),
      ...(paused === "1" || paused === "true" ? { paused: true } : {}),
    });
    return NextResponse.json(card, {
      headers: { "x-request-id": requestId, "cache-control": "no-store" },
    });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/superagent", method: "GET" });
  }
}
