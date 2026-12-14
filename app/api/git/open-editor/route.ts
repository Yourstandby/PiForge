import { spawn } from "node:child_process";

import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, hostFileAccessError } from "../../../../lib/host-files.ts";

export const dynamic = "force-dynamic";

/**
 * POST /api/git/open-editor { cwd } — 在编辑器里打开这个目录。
 *
 * 只认固定的几个命令名（不接受调用方传入的可执行文件），否则这就成了一个
 * "让任意命令行跑起来"的接口。找不到命令就回 404 + 人话原因，让面板提示。
 */
const EDITORS = ["code", "code-insiders", "cursor"];

export async function POST(req: Request) {
  const requestId = getRequestId(req);
  const body = (await req.json().catch(() => null)) as { cwd?: unknown } | null;
  const cwd = typeof body?.cwd === "string" ? body.cwd : null;
  if (!cwd) return jsonError(req, 400, "Missing cwd");

  try {
    await authorizeHostPath(cwd, "read", cwd);
  } catch (error) {
    return hostFileAccessError(req, error, "/api/git/open-editor", "POST");
  }

  for (const editor of EDITORS) {
    const started = await new Promise<boolean>((resolve) => {
      try {
        const child = spawn(editor, ["-n", cwd], { detached: true, stdio: "ignore", windowsHide: true });
        child.on("error", () => resolve(false));
        child.on("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
    if (started) return NextResponse.json({ ok: true, editor });
  }

  logApiError({
    route: "/api/git/open-editor",
    method: "POST",
    requestId,
    error: new Error("no supported editor on PATH"),
    params: { cwd },
    status: 404,
  });
  return NextResponse.json({ ok: false, reason: "找不到 code / cursor 命令" }, { status: 404 });
}
