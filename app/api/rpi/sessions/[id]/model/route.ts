/**
 * POST /api/rpi/sessions/[id]/model —— 切 rpi 会话的模型。
 *
 * 以前界面的「切模型」一律走 `agent.command`，而那条路只认 Host 里的 pi 会话；
 * rpi 会话不在那张表里，于是每次都是「切换模型失败」。这里给 rpi 一条自己的路，
 * 落到上游 `set_model`（它会**立即**改这一场会话的模型，不重启进程）。
 */
import { NextResponse } from "../../../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../../lib/api-error.ts";
import { RPI_CONTROL_CALL_TIMEOUT_MS } from "../../../../../../contract/rpi-deadlines.ts";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as { provider?: unknown; modelId?: unknown };
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if (!modelId) return jsonError(req, 400, "modelId is required");
    const provider = typeof body.provider === "string" && body.provider.trim() ? body.provider : null;
    const client = getAgentHostClient();
    const result = await client.call(
      "rpi.set_model",
      provider ? { sessionId: id, modelId, provider } : { sessionId: id, modelId },
      { timeoutMs: RPI_CONTROL_CALL_TIMEOUT_MS, signal: req.signal },
    );
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions/[id]/model", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
