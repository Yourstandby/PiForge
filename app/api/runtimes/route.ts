/**
 * GET /api/runtimes —— 设置页「agent 底座」那一段的数据源。
 *
 * 只读：切换底座是写 desktop-settings 的 `agentRuntime`（PUT /api/desktop-settings），
 * 不为同一个字段再开一个写入口，避免两处校验漂移。
 */
import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_AGENT_RUNTIME } from "../../../lib/agent-runtimes.ts";
import { readDesktopSettings } from "../../../lib/desktop-settings.ts";
import { listAgentRuntimeStatuses, resolveAgentRuntimeId } from "../../../agent-host/runtimes/index.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../lib/api-error.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const settings = readDesktopSettings(getAgentDir());
    const selected = resolveAgentRuntimeId(settings.agentRuntime);
    const runtimes = await listAgentRuntimeStatuses({
      resourcesPath: process.env.PIFORGE_RESOURCES_PATH ?? null,
      selected,
    });
    return NextResponse.json(
      { default: DEFAULT_AGENT_RUNTIME, selected, runtimes },
      { headers: { "x-request-id": requestId } },
    );
  } catch (error) {
    logApiError({ route: "/api/runtimes", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
