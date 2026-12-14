import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../../lib/host-files.ts";
import { readGitSync } from "../../../../lib/git-sync.ts";

export const dynamic = "force-dynamic";

// GET /api/git/sync?cwd=<absolute project dir> — 分支 / 上游 / 差距 / 增删行数（只读）
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  const cwd = new URL(req.url).searchParams.get("cwd");
  if (!cwd) return jsonError(req, 400, "Missing cwd");
  try {
    await authorizeHostPath(cwd, "list", cwd);
  } catch (error) {
    return hostFileAccessError(req, error, "/api/git/sync", "GET");
  }
  try {
    return NextResponse.json(await readGitSync(cwd));
  } catch (error) {
    logApiError({ route: "/api/git/sync", method: "GET", requestId, error, params: { cwd } });
    return NextResponse.json({ error: "读取仓库同步状态失败" }, { status: 500 });
  }
}
