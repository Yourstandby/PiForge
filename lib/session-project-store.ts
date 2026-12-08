import { copyFile, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { getSessionsDir, getAgentDir } from "../agent-host/agent-dir.ts";
import { isScratchSessionCwd } from "./session-reader.ts";
import { projectRootOf, sameProjectRoot } from "./project-root.ts";

/**
 * 项目级会话存储操作：列出一个项目根下的**全部**会话文件，供「删除项目」使用。
 *
 * 为什么必须在服务端全量枚举：侧栏只加载首页 20 条 + 每项目最新一条
 * （session-reader 的 latestPerProject），拿客户端那份列表去删，剩下的会话会在
 * 下次刷新时把项目原样顶回来——正是用户报的「移除后又出现」。
 *
 * 枚举技巧：会话按 cwd 分目录存（`<sessionsDir>/<cwd 编码>/<ts>_<id>.jsonl`），
 * 同一个目录里的会话共享 cwd，所以每个目录只读第一个文件的头部就能判断归属，
 * 不必把 700+ 个 jsonl 全读一遍。
 */
export interface ProjectSessionFile {
  id: string;
  path: string;
  cwd: string;
  size: number;
  mtimeMs: number;
}

/** 归档保留期：30 天后由 pruneTrash 清掉（启动 / 每次归档时顺手扫一次）。 */
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const HEADER_BYTES = 8 * 1024;

function isSessionFile(name: string): boolean {
  return name.endsWith(".jsonl") && !name.endsWith(".progress.jsonl");
}

/** `<timestamp>_<sessionId>.jsonl`：id 直接取最后一个下划线之后，不读内容。 */
function sessionIdFromFileName(name: string): string {
  const base = name.slice(0, -".jsonl".length);
  const cut = base.lastIndexOf("_");
  return cut >= 0 ? base.slice(cut + 1) : base;
}

async function readHeaderCwd(file: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.allocUnsafe(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    if (bytesRead === 0) return null;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    const header = JSON.parse(newline === -1 ? text : text.slice(0, newline)) as { cwd?: unknown };
    return typeof header.cwd === "string" && header.cwd.length > 0 ? header.cwd : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function getTrashDir(): string {
  return join(getAgentDir(), "trash");
}

/** 一个项目根下的全部会话（含归并进来的工具私有子目录），按时间倒序。 */
export async function listProjectSessions(root: string): Promise<ProjectSessionFile[]> {
  if (!projectRootOf(root)) return [];
  let dirNames: string[];
  try {
    const entries = await readdir(getSessionsDir(), { withFileTypes: true });
    dirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
  const sessions: ProjectSessionFile[] = [];
  for (const dirName of dirNames) {
    const dir = join(getSessionsDir(), dirName);
    let names: string[];
    try {
      names = (await readdir(dir)).filter(isSessionFile);
    } catch {
      continue;
    }
    if (names.length === 0) continue;
    const cwd = await readHeaderCwd(join(dir, names[0]));
    if (!cwd || isScratchSessionCwd(cwd) || !sameProjectRoot(cwd, root)) continue;
    for (const name of names) {
      const filePath = join(dir, name);
      try {
        const info = await stat(filePath);
        sessions.push({ id: sessionIdFromFileName(name), path: filePath, cwd, size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        // 刚被别的进程删掉：跳过即可。
      }
    }
  }
  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 把一批会话文件复制到 `<agentDir>/trash/<时间戳>/`，返回归档目录。 */
export async function archiveSessionFiles(files: ProjectSessionFile[], now = Date.now()): Promise<string> {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const target = join(getTrashDir(), stamp);
  await mkdir(target, { recursive: true });
  for (const file of files) {
    try {
      await copyFile(file.path, join(target, `${file.id}.jsonl`));
    } catch {
      // 单条复制失败不该中断整批：归档是兜底，不是必须全成。
    }
  }
  return target;
}

export interface TrashStats {
  entries: number;
  bytes: number;
  oldest: string | null;
}

export async function trashStats(): Promise<TrashStats> {
  let entries: string[];
  try {
    entries = (await readdir(getTrashDir(), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return { entries: 0, bytes: 0, oldest: null };
  }
  let bytes = 0;
  for (const entry of entries) {
    const dir = join(getTrashDir(), entry);
    try {
      for (const name of await readdir(dir)) {
        try {
          bytes += (await stat(join(dir, name))).size;
        } catch {
          // 统计失败不影响结果展示。
        }
      }
    } catch {
      // 目录被并发清掉。
    }
  }
  return { entries: entries.length, bytes, oldest: entries[0] ?? null };
}

/** 删掉超过保留期的归档；返回删除的归档批次数。 */
export async function pruneTrash(maxAgeMs = TRASH_RETENTION_MS, now = Date.now()): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = (await readdir(getTrashDir(), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const dir = join(getTrashDir(), entry);
    try {
      const info = await stat(dir);
      if (now - info.mtimeMs < maxAgeMs) continue;
      await rm(dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // 目录被并发删掉 / 无权限：下次再试。
    }
  }
  return removed;
}

/** 立刻清空回收站，返回删掉的批次数。 */
export async function clearTrash(): Promise<number> {
  return pruneTrash(-1);
}
