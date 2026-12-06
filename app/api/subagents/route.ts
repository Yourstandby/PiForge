import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/subagents — snapshot of the Host's sub-agent list.
 *
 * 面板写回的状态（钉住保留 / 已回收）是**按 id 挂在浏览器上的**，Host 只在内存里认，
 * 重启就没了。GET 这里顺手把它们盖上去，免得刷新后钉住的记录又变回可淘汰。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const snapshot = await getAgentHostClient().call("subagents.list", {});
    return NextResponse.json(snapshot, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/subagents", method: "GET" });
  }
}

/**
 * POST /api/subagents
 *   { action: "stop", id }                          — 中止一个跑着的子 Agent
 *   { action: "spawn", sessionId, cwd, name, task } — 人从面板派一个子 Agent
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  try {
    const body = (await req.json()) as {
      action?: string;
      id?: string;
      /** 钉住保留的目标状态；缺省 = true（面板的开关只发它要变成的那一侧）。 */
      resident?: boolean;
      sessionId?: string;
      cwd?: string;
      name?: string;
      task?: string;
    };
    if (body?.action === "spawn") {
      const sessionId = body.sessionId?.trim();
      const cwd = body.cwd?.trim();
      const name = body.name?.trim();
      const task = body.task?.trim();
      if (!sessionId || !cwd || !name || !task) {
        return jsonError(req, 400, "sessionId, cwd, name and task are required");
      }
      const started = await getAgentHostClient().call("subagents.spawn", {
        sessionId,
        cwd,
        name,
        task,
      });
      return NextResponse.json(started, { headers: { "x-request-id": requestId } });
    }
    if (body?.action === "stop") {
      const id = body.id?.trim();
      if (!id) return jsonError(req, 400, "id is required");
      const stopped = await getAgentHostClient().call("subagents.stop", { id });
      return NextResponse.json(stopped, { headers: { "x-request-id": requestId } });
    }
    /**
     * 「钉住保留」：只有被钉住的终态记录不参与自动回收。
     *
     * 为什么单独一条 action 而不是塞进 stop：停和留是相反的两件事，
     * 走同一个入口迟早有人把 resident 忘在 stop 分支里，一次误停就顺手把人钉住的记录放掉了。
     */
    if (body?.action === "resident") {
      const id = body.id?.trim();
      if (!id) return jsonError(req, 400, "id is required");
      const resident = body.resident !== false;
      const pinned = await getAgentHostClient().call("subagents.resident", { id, resident });
      return NextResponse.json(pinned, { headers: { "x-request-id": requestId } });
    }
    return jsonError(req, 400, "action must be 'stop', 'spawn' or 'resident'");
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/subagents", method: "POST" });
  }
}
