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
     * 这里先把会话在后台热起来、同时把命令投进去，HTTP 立刻回 202 ——
     * 界面上「发出去了」是毫秒级，等待只剩在 Agent 侧，不再串进人的操作路径。
     *
     * 投递与 ensure **并行**：旧写法是「ensure 成功后才投」，ensure 一抛错这条消息
     * 就彻底蒸发，只剩一行 console.error，人那边永远停在「已派发」。
     */
    if (body.type === "prompt" || body.type === "follow_up") {
      const dispatchedAt = Date.now();
      void deliverCold(client, id, { filePath, cwd, command: body, timeoutMs });
      /* 字段名刻意不叫 queued：那是「排进 follow-up 队列」的意思，前端会据此撤
         掉气泡等队列条。冷路径只是「已投递给正在启动的会话」，两者混用会让
         消息在界面上消失（气泡撤了、队列条却不来）。 */
      return NextResponse.json(
        { success: true, dispatched: true, cold: true, dispatchedAt },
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

/** 打日志用：不打印整段 prompt（可能是别人的代码片段）。 */
function brief(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 300 ? text.slice(0, 300) + "…" : text;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 冷会话的派发投递：ensure 与命令并行，投递用重试扛过冷启动窗口。
 *
 * Host 在 startRpcSession 期间会把 agent.command 排进队列（queueDuringStart），
 * 所以 SESSION_NOT_FOUND 只代表「还没热」，不是失败 —— 隔一会儿重投即可。
 * 真投不进去（ensure 失败 / 会话起不来 / 命令被拒）就写一条黑板记录，
 * 让面板上能看见这次派发没送到，而不是让 UI 一直停在「已派发」。
 */
async function deliverCold(
  client: ReturnType<typeof getAgentHostClient>,
  sessionId: string,
  params: { filePath: string; cwd: string; command: { type: string; [key: string]: unknown }; timeoutMs?: number },
): Promise<void> {
  const { filePath, cwd, command, timeoutMs } = params;
  const startedAt = Date.now();
  const deadline = startedAt + AGENT_ENSURE_TIMEOUT_MS + 30_000;
  /* ensure 自己跑自己的：它慢只影响延迟，不该再成为消息能不能到的前提。 */
  const ensured = client
    .call("agent.ensure", { sessionId, filePath, cwd }, { timeoutMs: AGENT_ENSURE_TIMEOUT_MS })
    .then(() => null)
    .catch((error: unknown) => error);

  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      await client.call("agent.command", { sessionId, command }, { timeoutMs });
      if (process.env.PIFORGE_DEBUG_ENSURE === "1") {
        console.log("[dispatch] cold delivered after", Date.now() - startedAt + "ms");
      }
      return;
    } catch (error) {
      lastError = error;
      const notLive = error instanceof AgentHostError && error.code === "SESSION_NOT_FOUND";
      if (!notLive) break;
      await sleep(250);
    }
  }

  /* 等 ensure 自己交代原因（它可能仍在跑，最多等 2s，判断失败不拖住收尾）。 */
  const ensureError = await Promise.race([ensured, sleep(2_000).then(() => null)]);
  const reason = brief(lastError ?? ensureError ?? new Error("未知原因"));
  console.error("[dispatch] cold delivery failed:", sessionId, reason);
  try {
    await client.call("board.post", {
      sessionId,
      kind: "note",
      name: "PiForge",
      text: "⚠️ 这条消息没有送到主 Agent：" + reason + "。会话可能没热起来，重发一次或在「单 Agent」里发一条再试。",
    });
  } catch {
    /* 连黑板都写不进去时只剩上面的日志，UI 另有「派发后无新记录」的兜底提示 */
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
