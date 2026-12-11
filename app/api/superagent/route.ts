import { NextResponse } from "../../../lib/next-server-shim.ts";
// POST /api/superagent 只转发 superagent.pause：不写配置、不重启 Host。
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
    const sessionId = params.get("sessionId");
    const card = await getAgentHostClient().call("superagent.overview", {
      ...(mode === "off" || mode === "observe" || mode === "auto" ? { mode } : {}),
      ...(paused === "1" || paused === "true" ? { paused: true } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
    return NextResponse.json(card, {
      headers: { "x-request-id": requestId, "cache-control": "no-store" },
    });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/superagent", method: "GET" });
  }
}

/**
 * POST /api/superagent — 暂停/恢复。
 *
 * 只转发一条 `superagent.pause`：Host 负责只翻开关（Source 继续记事件、在跑的 turn 不中断）。
 * 不写配置文件、不重启 Host，所以不存在「暂停导致丢事件」的路径。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => null)) as { paused?: unknown } | null;
    if (typeof body?.paused !== "boolean") {
      return NextResponse.json(
        { error: "paused must be a boolean", code: "E_INVALID_PARAMS" },
        { status: 400, headers: { "x-request-id": requestId, "cache-control": "no-store" } },
      );
    }
    const sessionId = (body as { sessionId?: unknown }).sessionId;
    const state = await getAgentHostClient().call("superagent.pause", {
      paused: body.paused,
      ...(typeof sessionId === "string" && sessionId ? { sessionId } : {}),
    });
    return NextResponse.json(state, {
      headers: { "x-request-id": requestId, "cache-control": "no-store" },
    });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/superagent", method: "POST" });
  }
}
