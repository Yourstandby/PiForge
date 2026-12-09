import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId } from "../../../lib/api-error.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/agents — 活会话集合的快照。
 *
 * 是 agentsFeed 的「补帧端点」：/api/agents/events 只推增量，订阅那一刻不补历史。
 * 页面打开得晚一点（或断流重连）就会一直显示「没人在跑」，直到下一次 start/stop
 * 广播 —— 那是分钟级甚至永远不到的等待。这条 GET 让 live-store 在握手时对一次账。
 *
 * 只回 sessions：activity / usage 属于另一条流（结算明细），拿空数组盖掉已有的
 * 一帧比不补更糟，客户端那边按「空则保留旧值」合并。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const snapshot = await getAgentHostClient().call("session.list", {});
    const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions.map(String) : [];
    return NextResponse.json({ sessions }, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/agents", method: "GET" });
  }
}
