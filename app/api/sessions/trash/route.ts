import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { clearTrash, pruneTrash, trashStats } from "../../../../lib/session-project-store.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";

/**
 * GET  /api/sessions/trash  → { entries, bytes, oldest }
 * POST /api/sessions/trash  → 立刻清空回收站（`{"removed": n}`）
 *
 * 归档（删除项目时选"移入回收站"）保留 30 天，过期批次在启动/归档时自动清理；
 * 这里同时提供手动清空，避免"安全网"变成磁盘黑洞。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  try {
    await pruneTrash().catch(() => 0);
    return NextResponse.json(await trashStats());
  } catch (error) {
    logApiError({ route: "/api/sessions/trash", method: "GET", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}

export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    return NextResponse.json({ removed: await clearTrash() });
  } catch (error) {
    logApiError({ route: "/api/sessions/trash", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
