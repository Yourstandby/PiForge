import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../../lib/host-files.ts";
import { fetchPulls, parseGitHubRemote } from "../../../../lib/github/pulls.ts";

export const dynamic = "force-dynamic";

const run = promisify(execFile);

/** `origin` 的 URL；没有远端就不是 GitHub 仓库，交给调用方给提示。 */
async function originUrl(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, "remote", "get-url", "origin"], { windowsHide: true });
    const url = stdout.trim();
    return url.length > 0 ? url : null;
  } catch {
    return null;
  }
}

// GET /api/github/pulls?cwd=<absolute project dir>
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  const cwd = new URL(req.url).searchParams.get("cwd");
  if (!cwd) return jsonError(req, 400, "Missing cwd");

  try {
    await authorizeHostPath(cwd, "list", cwd);
  } catch (error) {
    return hostFileAccessError(req, error, "/api/github/pulls", "GET");
  }

  try {
    const remote = await originUrl(cwd);
    if (!remote) {
      return NextResponse.json({ ok: false, repo: null, pulls: [], reason: "当前目录没有 origin 远端" });
    }
    const repo = parseGitHubRemote(remote);
    if (!repo) {
      return NextResponse.json({ ok: false, repo: null, pulls: [], reason: "origin 不是 GitHub 仓库" });
    }
    // 只读：token 只从环境读，绝不写进响应体。
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? undefined;
    const branch = new URL(req.url).searchParams.get("branch");
    const result = await fetchPulls(repo, { ...(token ? { token } : {}), ...(branch ? { branch } : {}) });
    return NextResponse.json({
      ok: result.ok,
      repo: repo.fullName,
      hasToken: Boolean(token),
      pulls: result.pulls,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (error) {
    logApiError({ route: "/api/github/pulls", method: "GET", requestId, error, params: { cwd } });
    return NextResponse.json({ ok: false, repo: null, pulls: [], reason: "读取 PR 失败" });
  }
}
