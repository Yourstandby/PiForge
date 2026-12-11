import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../../lib/api-error.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * 面板顶部的只读横幅 + 设置面板的心跳行，共用这一条。
 *
 * 为什么不让 Next 进程自己读锁：锁的持有者通常是 **Host** 进程（它在开会话时抢锁）。
 * 拿渲染进程的 pid 去比，正常的「Host 拿锁」会被判成「别人拿锁」，于是天天误报只读。
 * 判据必须落在 Host 里 —— 它知道自己的 pid。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const { searchParams } = new URL(req.url);
    const cwd = searchParams.get("cwd");
    if (!cwd) return jsonError(req, 400, "cwd is required");
    /* sessionId 可选：同一个 Host 里多个会话不能互相放行；不带时退回旧的「同 pid 放行」。 */
    const sessionId = searchParams.get("sessionId");
    const health = await getAgentHostClient().call("session.health", {
      cwd,
      ...(sessionId ? { sessionId } : {}),
    });
    return NextResponse.json(health, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/collab/health", method: "GET" });
  }
}
