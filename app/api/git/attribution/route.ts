import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../../lib/host-files.ts";
import { GitStatusError, readGitSnapshot } from "../../../../lib/git-status.ts";
import { buildRepoAttribution, recentSessionsInRepo } from "../../../../agent-host/session-attribution-io.ts";

export const dynamic = "force-dynamic";

/**
 * GET /api/git/attribution?cwd=<absolute project dir>&sessionId=<id>
 *
 * 把「工作区里变了什么」拆成「谁的」：本会话 / 其他会话 / 会话开始前就脏 / 未归属。
 * 只读、纯派生，不写任何状态。
 *
 * 不 import listRpcSessions：那条链要拉整个 SDK barrel（首导入约 1.3 s），
 * 而这里是文件树刷新时调的。其他账户从落盘会话的 header 里认（同仓库、近 12h），
 * 子 agent / 席位是 in-memory，不在这条路上。
 */
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  const params = new URL(req.url).searchParams;
  const cwd = params.get("cwd");
  const sessionId = params.get("sessionId");
  if (!cwd) return jsonError(req, 400, "Missing cwd");

  try {
    try {
      await authorizeHostPath(cwd, "list", cwd);
    } catch (error) {
      return hostFileAccessError(req, error, "/api/git/attribution", "GET");
    }
    const snapshot = await readGitSnapshot(cwd);
    if (!snapshot.repoRoot) {
      return NextResponse.json({ repoRoot: null, paths: [], summary: null, notGitRepo: true });
    }
    const changed = snapshot.files.map((file) => file.path);
    const others = recentSessionsInRepo({ repoRoot: snapshot.repoRoot }).map((session) => ({
      sessionId: session.sessionId,
      name: session.sessionId.slice(0, 8),
    }));
    const attribution = await buildRepoAttribution({
      repoRoot: snapshot.repoRoot,
      cwd,
      sessionId: sessionId ?? "",
      changed,
      others,
    });
    return NextResponse.json(attribution);
  } catch (error) {
    if (error instanceof GitStatusError && error.code === "NOT_GIT_REPOSITORY") {
      return NextResponse.json({ repoRoot: null, paths: [], summary: null, notGitRepo: true });
    }
    logApiError({ route: "/api/git/attribution", method: "GET", requestId, error, params: { cwd, sessionId } });
    return jsonError(req, 500, errorMessage(error));
  }
}
