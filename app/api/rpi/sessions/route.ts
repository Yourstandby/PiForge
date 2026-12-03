/**
 * /api/rpi/sessions —— rpi 底座会话的创建与列表。
 *
 * 只做透传：真正的会话与子进程归 agent-host 的 rpi-sessions 注册表管。
 * 路由不缓存、不推理，出错就把 Host 的错误码带回去（前端据此决定重试还是提示装 rpi）。
 */
import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";

export const dynamic = "force-dynamic";

/** 起一条 rpi 子进程可能要几秒（Rust 侧还要握手），比默认 15s 宽松一点。 */
const CREATE_TIMEOUT_MS = 30_000;

export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const client = getAgentHostClient();
    const result = await client.call("rpi.list", {});
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as { cwd?: unknown; sessionId?: unknown };
    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : process.cwd();
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId : undefined;
    const client = getAgentHostClient();
    const result = await client.call(
      "rpi.create",
      sessionId ? { cwd, sessionId } : { cwd },
      { timeoutMs: CREATE_TIMEOUT_MS },
    );
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
