import { NextResponse } from "../../../../lib/next-server-shim.ts";
import { existsSync, mkdirSync, statSync } from "fs";
import { isAbsolute, join, relative, resolve } from "path";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { registerHostAllowedRoot } from "../../../../lib/host-files.ts";

/**
 * POST /api/projects/create
 * body: { parentDir: string; name: string }
 *
 * 在父目录下创建一个空的项目文件夹并返回绝对路径。
 * 只允许「父目录 + 单层文件夹名」，名称里不允许出现路径分隔符或 ..，
 * 避免 UI 传参时意外写到别处。
 */
export async function POST(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = (await req.json()) as { parentDir?: unknown; name?: unknown };
    const parentDir = typeof body.parentDir === "string" ? body.parentDir.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";

    if (!parentDir || !isAbsolute(parentDir)) {
      return jsonError(req, 400, "parentDir must be an absolute path");
    }
    if (!name) {
      return jsonError(req, 400, "name is required");
    }
    if (name === "." || name === ".." || /[\\/]/.test(name)) {
      return jsonError(req, 400, "name must be a single folder name");
    }
    if (!existsSync(parentDir) || !statSync(parentDir).isDirectory()) {
      return jsonError(req, 400, "parentDir does not exist");
    }

    const target = resolve(join(parentDir, name));
    // 按路径段判断有没有逃出父目录：前缀比较是错的——parentDir "D:/work/Pi" 配
    // name "Pi2" 会得到 "D:/work/Pi2"，startsWith 照样通过。
    const escaped = relative(resolve(parentDir), target);
    if (!escaped || escaped.startsWith("..") || isAbsolute(escaped)) {
      return jsonError(req, 400, "name escapes parentDir");
    }

    if (existsSync(target)) {
      // 「创建新文件夹」和「选择现有文件夹」对同一个目录必须给同一个结果：
      // 目录已经在了就复用它（existed: true），而不是 409 让用户以为出错了。
      if (!statSync(target).isDirectory()) {
        return jsonError(req, 409, "A file with that name already exists");
      }
      await registerHostAllowedRoot(target);
      return NextResponse.json({ path: target, existed: true });
    }
    mkdirSync(target, { recursive: false });
    await registerHostAllowedRoot(target);

    return NextResponse.json({ path: target, existed: false });
  } catch (error) {
    logApiError({ route: "/api/projects/create", method: "POST", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
