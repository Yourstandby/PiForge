/**
 * POST /api/rpi/sessions/[id]/messages —— 往 rpi 会话发一条 prompt。
 *
 * 响应等的是上游对 prompt 的最终响应（可能很久，尤其带工具时），所以超时
 * 放宽到 10 分钟；过程增量走 /events 的 SSE，不走这里。
 */
import { NextResponse } from "../../../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../../lib/api-error.ts";
import { RPI_SEND_CALL_TIMEOUT_MS } from "../../../../../../contract/rpi-deadlines.ts";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const body = (await req.json().catch(() => ({}))) as { text?: unknown };
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) {
      return jsonError(req, 400, "text is required");
    }
    const client = getAgentHostClient();
    const result = await client.call(
      "rpi.send",
      { sessionId: id, text },
      { timeoutMs: RPI_SEND_CALL_TIMEOUT_MS, signal: req.signal },
    );
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions/[id]/messages", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
