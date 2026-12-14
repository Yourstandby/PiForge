import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../../lib/host-files.ts";
import { commitAndPush } from "../../../../lib/git-push.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/git/commit-push { cwd, message, createPullRequest? }
 *
 * 一个动作做完「add -A → commit → push -u origin <branch>（→ gh pr create --fill）」。
 * 要有明确 message 才动：空信息等于让用户写一条垃圾提交。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  const body = (await req.json().catch(() => null)) as
    | { cwd?: unknown; message?: unknown; createPullRequest?: unknown }
    | null;
  const cwd = typeof body?.cwd === "string" ? body.cwd : null;
  const message = typeof body?.message === "string" ? body.message : "";
  const createPullRequest = body?.createPullRequest === true;
  if (!cwd) return jsonError(req, 400, "Missing cwd");
  if (message.trim().length === 0) return jsonError(req, 400, "Missing commit message");

  try {
    // 写操作：路径必须是宿主授权的项目目录。
    await authorizeHostPath(cwd, "write", cwd);
  } catch (error) {
    return hostFileAccessError(req, error, "/api/git/commit-push", "POST");
  }

  try {
    return NextResponse.json(await commitAndPush({ cwd, message, createPullRequest }));
  } catch (error) {
    logApiError({ route: "/api/git/commit-push", method: "POST", requestId, error, params: { cwd } });
    return NextResponse.json({ ok: false, steps: [], reason: "提交/推送失败" }, { status: 500 });
  }
}
