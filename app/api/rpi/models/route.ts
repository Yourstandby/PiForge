/**
 * GET /api/rpi/models —— rpi 底座自己的模型目录。
 *
 * 与 `/api/models`（pi 的目录）分开：两份目录的 id 不通用，混着给用户是在制造
 * 「换了模型就 unknown model」的假象。前端在 rpi 会话里只用这一份。
 */
import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getAgentHostClient } from "../../../../lib/agent-host-client.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { RPI_CONTROL_CALL_TIMEOUT_MS } from "../../../../contract/rpi-deadlines.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const refresh = new URL(req.url).searchParams.has("refresh");
    const client = getAgentHostClient();
    const result = await client.call(
      "rpi.models",
      refresh ? { refresh: true } : {},
      { timeoutMs: RPI_CONTROL_CALL_TIMEOUT_MS, signal: req.signal },
    );
    return NextResponse.json(result, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/rpi/models", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
