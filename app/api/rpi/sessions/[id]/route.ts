/**
 * /api/rpi/sessions/[id]
 *   POST   → 打断当前 prompt（abort）
 *   DELETE → 关会话（收掉 rpi 子进程）
 */
import { NextResponse } from "../../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../../lib/api-error.ts";
import { RPI_CONTROL_CALL_TIMEOUT_MS } from "../../../../../contract/rpi-deadlines.ts";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const client = getAgentHostClient();
    const result = await client.call(
      "rpi.abort",
      { sessionId: id },
      { timeoutMs: RPI_CONTROL_CALL_TIMEOUT_MS, signal: req.signal },
    );
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions/[id]", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const requestId = getRequestId(req);
  try {
    const client = getAgentHostClient();
    const result = await client.call(
      "rpi.close",
      // 侧栏删除：关掉子进程并把落盘文件一起清掉（见 Host rpi.close 的 deleteFile）。
      { sessionId: id, deleteFile: true },
      { timeoutMs: RPI_CONTROL_CALL_TIMEOUT_MS, signal: req.signal },
    );
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/sessions/[id]", method: "DELETE", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
