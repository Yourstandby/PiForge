import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../../lib/host-files.ts";
import { readCommittedChanges } from "../../../../lib/git-committed.ts";

export const dynamic = "force-dynamic";

// GET /api/git/committed?cwd=<absolute project dir> — 分支相对基线**已提交**的改动（只读）
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  const cwd = new URL(req.url).searchParams.get("cwd");
  if (!cwd) return jsonError(req, 400, "Missing cwd");
  try {
    await authorizeHostPath(cwd, "list", cwd);
  } catch (error) {
    return hostFileAccessError(req, error, "/api/git/committed", "GET");
  }
  try {
    return NextResponse.json(await readCommittedChanges(cwd));
  } catch (error) {
    logApiError({ route: "/api/git/committed", method: "GET", requestId, error, params: { cwd } });
    return NextResponse.json({ base: null, files: [], error: "读取已提交改动失败" }, { status: 500 });
  }
}
