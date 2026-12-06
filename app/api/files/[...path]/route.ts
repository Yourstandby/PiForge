import { NextRequest, NextResponse } from "../../../../lib/next-server-shim.ts";
import fs from "fs";
import path from "path";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../../lib/api-error.ts";
import { authorizeHostPath, describeHostAccessDenied } from "../../../../lib/host-files.ts";
import { jsonAgentHostError } from "../../../../lib/agent-host-http.ts";
import { isWindowsAbsolutePath, normalizeSlashes } from "../../../../lib/path-text.ts";
import { validateWritablePath } from "../../../../lib/path-policy.ts";
import {
  DEFAULT_DIR_LIST_LIMIT,
  filterDirEntryNames,
  finalizeDirListEntries,
  getAudioMime,
  getImageMime,
  getLanguage,
  parseByteRange,
  type DirListEntry,
} from "../../../../lib/file-browser.ts";

/**
 * The host owns the file policy: it canonicalizes the path (realpath) and
 * checks allowed roots + writable-path rules. Next performs the IO only on the
 * canonical path returned here.
 */
function fileAccessError(
  req: NextRequest,
  error: unknown,
  method: string,
  target?: string,
): Response {
  // 路径不存在 → 404（附路径），真越权 → 403（附权限原因）：面板上要能看出
  // 是「链接指到了别的项目」还是「这文件不让读」。
  const denied = describeHostAccessDenied(error, target);
  if (denied) return jsonError(req, denied.status, denied.message);
  return jsonAgentHostError(req, error, { route: "/api/files/[...path]", method });
}

const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
const TEXT_WRITE_MAX_BYTES = 512 * 1024;
const IMAGE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
/** Binary uploads (PDF/Excel/images) via POST multipart/form-data. */
const UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
/** `type=raw` streams the file as-is so non-text attachments can be fetched. */
const RAW_DOWNLOAD_MIME = "application/octet-stream";

function filePathFromSegments(segments: string[]): string {
  const joined = segments.join("/");
  const slashJoined = normalizeSlashes(joined);
  if (isWindowsAbsolutePath(slashJoined)) return slashJoined;
  return "/" + joined.replace(/^\/+/, "");
}

function createFileBodyStream(filePath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const fileStream = fs.createReadStream(filePath, range);
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      fileStream.on("data", (chunk: Uint8Array | string) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
        } catch {
          closed = true;
          fileStream.destroy();
        }
      });
      fileStream.once("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // The browser may cancel media probes before the file stream ends.
        }
      });
      fileStream.once("error", (error) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(error);
        } catch {
          // The response was already abandoned by the client.
        }
      });
    },
    cancel() {
      closed = true;
      fileStream.destroy();
    },
  });
}

function streamFile(filePath: string, stat: fs.Stats, contentType: string, rangeHeader: string | null): Response {
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "Accept-Ranges": "bytes",
  };

  if (!rangeHeader) {
    return new Response(createFileBodyStream(filePath), {
      headers: {
        ...headers,
        "Content-Length": String(stat.size),
      },
    });
  }

  const parsed = parseByteRange(rangeHeader, stat.size);
  if (!parsed.ok) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  const { start, end } = parsed;
  const chunkSize = end - start + 1;
  return new Response(createFileBodyStream(filePath, { start, end }), {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(chunkSize),
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    },
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const requestId = getRequestId(request);
  try {
    const { path: segments } = await params;
    const filePath = filePathFromSegments(segments);
    const type = request.nextUrl.searchParams.get("type") ?? "list";

    let realPath: string;
    try {
      realPath = await authorizeHostPath(filePath, "read");
    } catch (error) {
      return fileAccessError(request, error, "GET", filePath);
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(realPath);
    } catch {
      return jsonError(request, 404, "Not found");
    }

    if (stat.isSymbolicLink()) {
      return jsonError(request, 403, "Symlinks are not accessible");
    }

    if (type === "raw") {
      if (!stat.isFile()) {
        return jsonError(request, 400, "Not a file");
      }
      const mime = getImageMime(realPath) ?? getAudioMime(realPath) ?? RAW_DOWNLOAD_MIME;
      return streamFile(realPath, stat, mime, request.headers.get("range"));
    }

    if (type === "read") {
      if (!stat.isFile()) {
        return jsonError(request, 400, "Not a file");
      }
      const imageMime = getImageMime(realPath);
      if (imageMime) {
        if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
          return jsonError(request, 413, "Image too large (>10MB)");
        }
        return streamFile(realPath, stat, imageMime, request.headers.get("range"));
      }
      const audioMime = getAudioMime(realPath);
      if (audioMime) {
        return streamFile(realPath, stat, audioMime, request.headers.get("range"));
      }
      if (stat.size > TEXT_PREVIEW_MAX_BYTES) {
        return jsonError(request, 413, "File too large for preview (>256KB)");
      }
      const content = await fs.promises.readFile(realPath, "utf-8");
      const language = getLanguage(realPath);
      return NextResponse.json({ content, language, size: stat.size });
    }

    if (type === "watch") {
      if (!stat.isFile()) {
        return jsonError(request, 400, "Not a file");
      }
      let watcher: fs.FSWatcher | null = null;
      const stream = new ReadableStream({
        start(controller) {
          const send = (eventName: string, data: Record<string, unknown>) => {
            const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
            try {
              controller.enqueue(new TextEncoder().encode(payload));
            } catch {
              // client disconnected
            }
          };
          // Send initial ping so client knows connection is live
          send("connected", { filePath: realPath });
          try {
            watcher = fs.watch(realPath, () => {
              fs.promises.stat(realPath)
                .then((s) => {
                  send("change", { mtime: s.mtime.toISOString(), size: s.size });
                })
                .catch(() => {
                  send("change", { mtime: new Date().toISOString(), size: 0 });
                });
            });
            watcher.on("error", () => {
              try { controller.close(); } catch { /* ignore */ }
            });
          } catch {
            send("error", { message: "Failed to watch file" });
            controller.close();
          }
        },
        cancel() {
          try { watcher?.close(); } catch { /* ignore */ }
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // type === "list"
    if (!stat.isDirectory()) {
      return jsonError(request, 400, "Not a directory");
    }

    /**
     * 一次 `readdir` 拿类型，不再对每个条目 stat：
     *   - 唯一消费者（FileExplorer）只用 name / isDir，size 与 modified 从未被读取；
     *   - 逐条 stat 是 O(条目数) 的 syscall。实测 984 项 26.7 ms → 0.6 ms；
     *     仓库根下的 `.fast`（几千个编译产物）从 632 ms 降到 ~15 ms。
     * 符号链接仍 stat 一次，保持"指向目录的链接显示成目录"这段语义不变。
     */
    const dirents = await fs.promises.readdir(realPath, { withFileTypes: true });
    const byName = new Map(dirents.map((dirent) => [dirent.name, dirent]));
    const { names: limitedNames, truncated: nameTruncated } = filterDirEntryNames(
      [...byName.keys()],
      DEFAULT_DIR_LIST_LIMIT
    );
    const linkIsDir = new Map<string, boolean>();
    await Promise.all(
      limitedNames
        .filter((name) => byName.get(name)?.isSymbolicLink())
        .map(async (name) => {
          try {
            const s = await fs.promises.stat(path.join(realPath, name));
            linkIsDir.set(name, s.isDirectory());
          } catch {
            /* dangling link: treat it as a file */
          }
        })
    );
    const raw: DirListEntry[] = limitedNames.map((name) => ({
      name,
      isDir: byName.get(name)?.isDirectory() ?? linkIsDir.get(name) ?? false,
      size: 0,
      modified: "",
    }));
    const { entries, truncated: finalizeTruncated } = finalizeDirListEntries(
      raw,
      DEFAULT_DIR_LIST_LIMIT
    );
    const truncated = nameTruncated || finalizeTruncated;

    return NextResponse.json({ entries, path: realPath, truncated });
  } catch (error) {
    logApiError({ route: "/api/files/[...path]", method: "GET", requestId, error });
    return jsonError(request, 500, errorMessage(error));
  }
}

/**
 * POST /api/files/<path> — multipart/form-data upload (single `file` field).
 *
 * Creates the target file inside an allowed root (the parent directory must
 * already exist) so dropped/pasted non-text attachments land on disk before
 * the agent or a later parser reads them. Existing symlinks are rejected so an
 * upload cannot be redirected outside the root.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const requestId = getRequestId(request);
  try {
    const { path: segments } = await params;
    const filePath = filePathFromSegments(segments);

    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return jsonError(request, 415, "multipart/form-data required");
    }

    let targetPath: string;
    try {
      targetPath = await authorizeHostPath(filePath, "write");
    } catch (error) {
      return fileAccessError(request, error, "POST", filePath);
    }

    const writeError = validateWritablePath(targetPath);
    if (writeError) {
      return jsonError(request, 403, writeError);
    }

    try {
      const existing = await fs.promises.lstat(targetPath);
      if (existing.isSymbolicLink()) {
        return jsonError(request, 403, "Symlink targets are not writable");
      }
      if (existing.isDirectory()) {
        return jsonError(request, 400, "Target is a directory");
      }
    } catch {
      // New file: the parent was authorized above.
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError(request, 400, "Invalid multipart body");
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return jsonError(request, 400, "file field required");
    }
    if (file.size > UPLOAD_MAX_BYTES) {
      return jsonError(
        request,
        413,
        `File too large (>${UPLOAD_MAX_BYTES / (1024 * 1024)}MB)`
      );
    }

    /*
     * 父目录不存在的上传要能成功。
     *
     * 以前这里直接 writeFile，目录缺失就抛 ENOENT，被外层映射成
     * 「文件不存在：<目标>」—— 人只会以为路径写错了，猜不到要自己先建目录。
     * 目标已经在 authorizeHostPath 里按父目录的真实路径授权过，这里补建的是
     * 同一个父目录，不会把写权限放大到别处。
     */
    const parent = path.dirname(targetPath);
    try {
      await fs.promises.access(parent);
    } catch {
      try {
        await fs.promises.mkdir(parent, { recursive: true });
      } catch (error) {
        return jsonError(request, 500, "无法创建目录 " + parent + "：" + errorMessage(error));
      }
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    await fs.promises.writeFile(targetPath, bytes);

    return NextResponse.json({
      success: true,
      path: targetPath,
      name: path.basename(targetPath),
      size: bytes.length,
      mimeType: file.type || RAW_DOWNLOAD_MIME,
    });
  } catch (error) {
    logApiError({ route: "/api/files/[...path]", method: "POST", requestId, error });
    return jsonError(request, 500, errorMessage(error));
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const requestId = getRequestId(request);
  try {
    const { path: segments } = await params;
    const filePath = filePathFromSegments(segments);

    let realPath: string;
    try {
      realPath = await authorizeHostPath(filePath, "write");
    } catch (error) {
      return fileAccessError(request, error, "PUT", filePath);
    }

    // Reject writes to version-control metadata, node_modules internals, and
    // .env files even when the path is inside an allowed root. Prevents a
    // compromised agent from planting a postinstall hook or overwriting
    // .git/config to establish persistence. (GET intentionally not restricted.)
    const writeError = validateWritablePath(realPath);
    if (writeError) {
      return jsonError(request, 403, writeError);
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(realPath);
    } catch {
      return jsonError(request, 404, "Not found");
    }

    if (stat.isSymbolicLink()) {
      return jsonError(request, 403, "Symlink targets are not writable");
    }

    if (!stat.isFile()) {
      return jsonError(request, 400, "Not a file");
    }

    const body = await request.json() as { content?: string };
    if (typeof body.content !== "string") {
      return jsonError(request, 400, "content required");
    }

    const contentBytes = Buffer.byteLength(body.content, "utf-8");
    if (contentBytes > TEXT_WRITE_MAX_BYTES) {
      return jsonError(request, 413, `File too large (>${TEXT_WRITE_MAX_BYTES / 1024}KB)`);
    }

    await fs.promises.writeFile(realPath, body.content, "utf-8");
    const newStat = await fs.promises.lstat(realPath);

    return NextResponse.json({ success: true, size: newStat.size });
  } catch (error) {
    logApiError({ route: "/api/files/[...path]", method: "PUT", requestId, error });
    return jsonError(request, 500, errorMessage(error));
  }
}

/** 文件名白名单：不允许包含路径分隔符与 Windows 非法字符。 */
const FILE_OP_NAME_RE = /^[^/\\:*?"<>|]+$/;
const FILE_OPS = ["rename", "move", "copy", "delete", "mkdir", "touch"] as const;
type FileOp = (typeof FILE_OPS)[number];

function isFileOp(value: string): value is FileOp {
  return (FILE_OPS as readonly string[]).includes(value);
}

/**
 * 文件操作（文件树右键菜单）：rename / move / copy / delete / mkdir / touch。
 *
 * 策略仍然只归 Host：源路径与目标目录各跑一次 `files.authorize`，Next 只拿到
 * realpath 之后才落盘；`validateWritablePath` 继续挡住 .git / node_modules / .env。
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const requestId = getRequestId(request);
  try {
    const { path: segments } = await params;
    const filePath = filePathFromSegments(segments);
    const body = (await request.json().catch(() => null)) as
      | { op?: unknown; name?: unknown; to?: unknown }
      | null;
    const op = typeof body?.op === "string" ? body.op : "";
    if (!isFileOp(op)) {
      return jsonError(request, 400, "op must be one of rename|move|copy|delete|mkdir|touch");
    }

    // 1) 源路径授权：复制只需要读权限，其余（删除 / 改名 / 移动）都要写权限。
    let sourcePath: string;
    try {
      sourcePath = await authorizeHostPath(filePath, op === "copy" ? "read" : "write");
    } catch (error) {
      return fileAccessError(request, error, "PATCH", filePath);
    }

    if (op !== "copy") {
      const sourcePolicyError = validateWritablePath(sourcePath);
      if (sourcePolicyError) return jsonError(request, 403, sourcePolicyError);
    }

    // 2) 目标路径（mkdir / touch 的 path 就是父目录本身）
    let destPath: string | null = null;
    if (op === "rename" || op === "mkdir" || op === "touch") {
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name || !FILE_OP_NAME_RE.test(name) || name === "." || name === "..") {
        return jsonError(request, 400, "name 不合法");
      }
      destPath = op === "rename" ? path.join(path.dirname(sourcePath), name) : path.join(sourcePath, name);
    } else if (op === "move" || op === "copy") {
      const to = typeof body?.to === "string" && body.to ? body.to : "";
      if (!to) return jsonError(request, 400, "to（目标目录）必填");
      let destDir: string;
      try {
        destDir = await authorizeHostPath(to, "write");
      } catch (error) {
        return fileAccessError(request, error, "PATCH", to);
      }
      destPath = path.join(destDir, path.basename(sourcePath));
    }

    if (destPath) {
      const destPolicyError = validateWritablePath(destPath);
      if (destPolicyError) return jsonError(request, 403, destPolicyError);
      if (path.resolve(destPath) === path.resolve(sourcePath)) {
        return jsonError(request, 400, "源路径与目标路径相同");
      }
      // 目录自嵌套（把 A 复制/移动到 A 的子目录）会让 cp/rm 无限递归。
      // mkdir / touch 的 dest 本来就在源目录（父目录）内部，不适用这条。
      if (op === "copy" || op === "move") {
        const sourcePrefix = path.resolve(sourcePath) + path.sep;
        if (path.resolve(destPath).startsWith(sourcePrefix)) {
          return jsonError(request, 400, "目标路径不能在源目录内部");
        }
      }
    }

    // 3) 落盘
    switch (op) {
      case "mkdir":
        await fs.promises.mkdir(destPath as string);
        break;
      case "touch": {
        const handle = await fs.promises.open(destPath as string, "wx");
        await handle.close();
        break;
      }
      case "rename":
      case "move": {
        const target = destPath as string;
        if (fs.existsSync(target)) return jsonError(request, 409, "目标已存在");
        try {
          await fs.promises.rename(sourcePath, target);
        } catch (error) {
          // Windows 上跨盘 rename 报 EPERM / EXDEV：退化成 复制 + 删除。
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EXDEV" && code !== "EPERM") throw error;
          await fs.promises.cp(sourcePath, target, { recursive: true, errorOnExist: true, force: false });
          await fs.promises.rm(sourcePath, { recursive: true, force: true });
        }
        break;
      }
      case "copy":
        await fs.promises.cp(sourcePath, destPath as string, { recursive: true, errorOnExist: true, force: false });
        break;
      case "delete":
        await fs.promises.rm(sourcePath, { recursive: true, force: false });
        break;
    }

    return NextResponse.json({ success: true, path: destPath ?? sourcePath });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") return jsonError(request, 409, "目标已存在");
    if (code === "ENOENT") return jsonError(request, 404, "Not found");
    logApiError({ route: "/api/files/[...path]", method: "PATCH", requestId, error });
    return jsonError(request, 500, errorMessage(error));
  }
}
