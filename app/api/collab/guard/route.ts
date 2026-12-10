import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * 收尾守卫的总开关（设置面板那一个 toggle）。
 *
 * 必须走 Host：开关读的是 **Host 进程**的 PIFORGE_TURNEND_GUARD，守卫也挂在 Host 的
 * agent_end 上。在这里改 process.env 只会改到渲染进程 —— 界面显示「已关闭」而守卫照跑，
 * 那比没有开关更坏：人以为关掉了。
 */
export async function POST(req: Request) {
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") return jsonError(req, 400, "enabled must be a boolean");
    const flag = await getAgentHostClient().call("guard.flag", { enabled: body.enabled });
    return NextResponse.json(flag, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/collab/guard", method: "POST" });
  }
}
