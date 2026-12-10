import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { listInstalledCaps } from "../../../../lib/collab/installed-caps.ts";

export const dynamic = "force-dynamic";

/**
 * 协作面板「能力」区块的数据源：这台机器上真的装了哪些 MCP server / skill。
 *
 * 为什么要专门一条路由：面板是客户端组件，不能直接 import lib/mcp-config（Node 侧读盘）。
 * 池子以前是手写的 CAP_POOL 常量，于是"可以接入"里全是装不了的东西 —— 这里改成
 * 读真实清单，装了什么才列什么。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    const { searchParams } = new URL(req.url);
    const cwd = searchParams.get("cwd") ?? undefined;
    const caps = await listInstalledCaps(cwd ? { cwd } : {});
    return NextResponse.json({ caps }, { headers: { "x-request-id": requestId } });
  } catch (error) {
    logApiError({ route: "/api/collab/installed-caps", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
