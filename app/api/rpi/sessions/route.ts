/**
 * /api/rpi/sessions —— rpi 底座会话的创建与列表。
 *
 * 只做透传：真正的会话与子进程归 agent-host 的 rpi-sessions 注册表管。
 * 路由不缓存、不推理，出错就把 Host 的错误码带回去（前端据此决定重试还是提示装 rpi）。
 */
import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { RPI_CREATE_CALL_TIMEOUT_MS } from "../../../../contract/rpi-deadlines.ts";
import { invalidateRpiSessionIndex } from "../../../../lib/rpi-session-index.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const client = getAgentHostClient();
    const result = await client.call("rpi.list", {}, { signal: req.signal });
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as {
      cwd?: unknown;
      sessionId?: unknown;
      resumePath?: unknown;
    };
    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : process.cwd();
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId : undefined;
    const resumePath =
      typeof body.resumePath === "string" && body.resumePath.trim() ? body.resumePath : undefined;
    const client = getAgentHostClient();

    /**
     * 与 pi 的 /api/agent/new 同一条闸门：项目含 `.pi` 配置 / 技能时先让用户决定信任。
     * 少了这一步，rpi 底座会在**没有任何提示**的情况下起会话，项目级设置静默不生效。
     */
    const trustGate = await client.call("trust.evaluate", { cwd });
    if (trustGate.action === "prompt") {
      return NextResponse.json(trustGate.payload, {
        status: 409,
        headers: { "x-request-id": requestId },
      });
    }

    const result = await client.call(
      "rpi.create",
      {
        cwd,
        ...(sessionId ? { sessionId } : {}),
        ...(resumePath ? { resumePath } : {}),
      },
      // signal：调用方放弃（关标签 / 请求中断）时立刻放下这条 RPC，
      // 不再默默占着一个 pending，等宿主 30s 后才由超时收尾。
      { timeoutMs: RPI_CREATE_CALL_TIMEOUT_MS, signal: req.signal },
    );
    // 刚建好的会话要立刻能出现在侧栏：索引带 10s TTL，不主动失效就得等一轮刷新。
    invalidateRpiSessionIndex();
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
