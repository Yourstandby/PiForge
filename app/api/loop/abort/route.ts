import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError } from "../../../../lib/api-error.ts";
import { validateRequestOrigin } from "../../../../lib/auth-policy.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/loop/abort — { cwd }
 *
 * 手动「停止 Loop」关掉迭代账本里开着的那一轮。会话的 abort 只停 agent，
 * 账本不关的话 Loop 按钮会一直停在「停止 Loop」点不动。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  const originError = validateRequestOrigin(req);
  if (originError) return jsonError(req, 403, originError);
  try {
    const body = (await req.json()) as { cwd?: string };
    const cwd = body?.cwd?.trim();
    if (!cwd) return jsonError(req, 400, "cwd is required");
    const aborted = await getAgentHostClient().call("loop.abort", { cwd });
    return NextResponse.json(aborted, { headers: { "x-request-id": requestId } });
  } catch (error) {
    return jsonAgentHostError(req, error, { route: "/api/loop/abort", method: "POST" });
  }
}
