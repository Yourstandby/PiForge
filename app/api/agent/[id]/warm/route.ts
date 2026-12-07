import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../../../lib/auth-policy.ts";
import { resolveSessionPath, getHeaderAsync } from "../../../../../lib/session-reader.ts";
import { getAgentHostClient } from "../../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../../lib/agent-host-http.ts";
import { AGENT_ENSURE_TIMEOUT_MS } from "../../../../../lib/agent-commands.ts";
import { evaluateTrustCached, type TrustVerdict } from "../../../../../lib/trust-verdict-cache.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/agent/[id]/warm — 把会话在 Host 里"热"起来，但不发任何 prompt。
 *
 * 为什么要这一步：Host 的 RpcSession 只在第一次用到时才 ensure（读 jsonl + 装扩展
 * + 解析工具），冷会话的 prompt 会连带这次 ensure 一起等上几分钟。协作面板在打开时
 * 先预热，人真正写板时派发就只剩一次 RPC 往返（毫秒级）。
 *
 * 与 events 路由同一道信任闸门：未信任时返回 409 + payload，不建会话。
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  const { id } = await params;
  const client = getAgentHostClient();
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) return jsonError(req, 404, "Session not found");
    const header = await getHeaderAsync(filePath);
    const cwd = header?.cwd ?? process.cwd();

    const trustGate = await evaluateTrustCached(
      (target: string) => client.call("trust.evaluate", { cwd: target }) as Promise<TrustVerdict>,
      cwd,
    );
    if (trustGate.action === "prompt") {
      return NextResponse.json({ ...trustGate.payload, needsTrust: true }, { status: 409 });
    }

    await client.call("agent.ensure", { sessionId: id, filePath, cwd }, { timeoutMs: AGENT_ENSURE_TIMEOUT_MS });
    return NextResponse.json({ warmed: true }, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/agent/[id]/warm", method: "POST" });
  }
}
