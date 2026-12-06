import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { resolveSessionPath, getHeaderAsync } from "../../../../lib/session-reader.ts";
import { getAgentHostClient, AgentHostError } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";
import { getRequestId, jsonError } from "../../../../lib/api-error.ts";
import { evaluateTrustCached, type TrustVerdict } from "../../../../lib/trust-verdict-cache.ts";
import {
  AGENT_ENSURE_TIMEOUT_MS,
  agentCommandTimeoutMs,
  validateAgentCommand,
} from "../../../../lib/agent-commands.ts";

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const body = await req.json() as { type: string; [key: string]: unknown };

    // Defense in depth at the HTTP boundary; the host validates again.
    const cmdError = validateAgentCommand(body);
    if (cmdError) {
      return jsonError(req, 400, cmdError);
    }

    const client = getAgentHostClient();
    // 压缩/分叉/重载扩展会等一次模型往返，几分钟都正常 —— 不能套 15s 默认超时。
    const timeoutMs = agentCommandTimeoutMs(body);
    try {
      const result = await client.call("agent.command", { sessionId: id, command: body }, { timeoutMs });
      return NextResponse.json({ success: true, data: result.data });
    } catch (error) {
      if (!(error instanceof AgentHostError) || error.code !== "SESSION_NOT_FOUND") {
        throw error;
      }
    }

    // Cold path: the session is not live yet. Resolve its file, run the trust
    // gate, let the host start it, then retry the command.
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return jsonError(req, 404, "Session not found");
    }

    const header = await getHeaderAsync(filePath);
    const cwd = header?.cwd ?? process.cwd();

    /* 缓存住的判定直接答：Host 冷启动那几秒只付一次，不再串进每一次派发。 */
    const trustGate = await evaluateTrustCached(
      (target: string) => client.call("trust.evaluate", { cwd: target }) as Promise<TrustVerdict>,
      cwd,
    );
    if (trustGate.action === "prompt") {
      return NextResponse.json(trustGate.payload, { status: 409 });
    }

    /**
     * 派发类命令（prompt / follow_up）不等 ensure：冷启动要读 jsonl、装扩展、
     * 起 MCP，几十秒起步，而 prompt 在 Host 里本来就是 fire-and-forget。
     * 这里先把会话在后台热起来、热完再把这条命令投进去，HTTP 立刻回 202 ——
     * 界面上「发出去了」是毫秒级，等待只剩在 Agent 侧，不再串进人的操作路径。
     */
    if (body.type === "prompt" || body.type === "follow_up") {
      const dispatchedAt = Date.now();
      void (async () => {
        try {
          await client.call("agent.ensure", { sessionId: id, filePath, cwd }, { timeoutMs: AGENT_ENSURE_TIMEOUT_MS });
          await client.call("agent.command", { sessionId: id, command: body }, { timeoutMs });
          if (process.env.PIFORGE_DEBUG_ENSURE === "1") {
            console.log("[dispatch] cold delivered after", Date.now() - dispatchedAt + "ms");
          }
        } catch (error) {
          console.error("[dispatch] cold delivery failed:", error);
        }
      })();
      return NextResponse.json(
        { success: true, queued: true, cold: true, dispatchedAt },
        { status: 202, headers: { "x-request-id": getRequestId(req) } },
      );
    }

    await client.call("agent.ensure", { sessionId: id, filePath, cwd }, { timeoutMs: AGENT_ENSURE_TIMEOUT_MS });
    const result = await client.call("agent.command", { sessionId: id, command: body }, { timeoutMs });
    return NextResponse.json({ success: true, data: result.data });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/agent/[id]", method: "POST" });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const state = await getAgentHostClient().call("agent.state", { sessionId: id });
    return NextResponse.json(state);
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/agent/[id]", method: "GET" });
  }
}
