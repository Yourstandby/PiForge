/**
 * rpi 会话索引：让侧栏能看见 rpi 跑过的对话。
 *
 * 为什么要单独一套扫描，而不是丢给 lib/session-reader.ts：
 *
 *   - **格式不同**。rpi 落盘是它自己的 v4（第一行 `{"kind":"header","version":4,…}`，
 *     条目是 `{"kind":"entry",…}`），pi 是 v3（`{"type":"session","version":3,…}`）。
 *     pi 的解析器遇到 v4 第一行就 `return null`，rpi 会话会静默从列表里消失 ——
 *     这正是「rpi 跑的对话没记录」的直接原因。
 *   - **目录不同**。pi 是 `<agentDir>/sessions/<slug>/<file>.jsonl`，
 *     rpi 是 `<agentDir>/rpi-sessions/<slug>/<timestamp>_<id>.jsonl`。
 *   - **根目录里还混着边件的帧日志**（`<sessionId>.jsonl`，一场会话几百 KB 的
 *     RPC 帧）。那不是会话，必须按文件名排除，否则侧栏会多出一堆假会话。
 *
 * 索引只做 readdir + stat，内容（标题 / 第一条消息 / 用户消息数）只为当前分页
 * 窗口内的文件读取，与 pi 那边同一套预算：不要把整棵树解析一遍。
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { basename, join } from "node:path";
import type { SessionInfo } from "./types.ts";

export interface RpiSessionFileRef {
  path: string;
  mtimeMs: number;
  size: number;
}

/** rpi 的会话文件名：`<ISO 时间戳>_<id>.jsonl`。 */
const SESSION_FILE_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_.+\.jsonl$/;
/** 快速预筛：不匹配的行直接跳过 JSON.parse。 */
const HEADER_RE = /"kind"\s*:\s*"header"/;
const ENTRY_RE = /"kind"\s*:\s*"entry"/;
const USER_RE = /"role"\s*:\s*"user"/;

const INDEX_TTL_MS = 10_000;
const INFO_CACHE_LIMIT = 200;

interface IndexState {
  files: RpiSessionFileRef[] | null;
  at: number;
  inflight: Promise<RpiSessionFileRef[]> | null;
}

interface InfoCacheEntry {
  mtimeMs: number;
  size: number;
  info: SessionInfo | null;
}

declare global {
  var __piforgeRpiSessionIndexState: IndexState | undefined;
  var __piforgeRpiSessionInfoCache: Map<string, InfoCacheEntry> | undefined;
}

function indexState(): IndexState {
  if (!globalThis.__piforgeRpiSessionIndexState) {
    globalThis.__piforgeRpiSessionIndexState = { files: null, at: 0, inflight: null };
  }
  return globalThis.__piforgeRpiSessionIndexState;
}

function infoCache(): Map<string, InfoCacheEntry> {
  if (!globalThis.__piforgeRpiSessionInfoCache) {
    globalThis.__piforgeRpiSessionInfoCache = new Map();
  }
  return globalThis.__piforgeRpiSessionInfoCache;
}

/** 建会话 / 关会话之后调用：不然 10s 内还看不到新会话。 */
export function invalidateRpiSessionIndex(): void {
  const state = indexState();
  state.files = null;
  state.at = 0;
}

/**
 * 目录扫描：根目录下既有 `<slug>/`（会话），也有 `<sessionId>.jsonl`（帧日志）。
 * 只认符合 `<时间戳>_<id>.jsonl` 的文件，日志一个都不列。
 */
export async function scanRpiSessionFiles(root: string): Promise<RpiSessionFileRef[]> {
  // 还没有 rpi 会话不是错误：目录不存在就当空列表。
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const candidates: string[] = [];
  const pendingDirs: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) pendingDirs.push(join(root, entry.name));
    else if (SESSION_FILE_RE.test(entry.name)) candidates.push(join(root, entry.name));
  }
  for (const dir of pendingDirs) {
    try {
      for (const name of await readdir(dir)) {
        if (SESSION_FILE_RE.test(name)) candidates.push(join(dir, name));
      }
    } catch {
      // 子目录不可读：跳过，不影响其它会话
    }
  }
  const refs = await Promise.all(
    candidates.map(async (path): Promise<RpiSessionFileRef | null> => {
      try {
        const info = await stat(path);
        if (!info.isFile()) return null;
        return { path, mtimeMs: info.mtimeMs, size: info.size };
      } catch {
        return null;
      }
    }),
  );
  return refs.filter((ref): ref is RpiSessionFileRef => ref !== null);
}

/** 带 TTL 的索引；并发调用共用一次扫描。 */
export async function getRpiSessionIndex(root: string): Promise<RpiSessionFileRef[]> {
  const state = indexState();
  if (state.files && Date.now() - state.at < INDEX_TTL_MS) return state.files;
  if (state.inflight) return state.inflight;
  const scan = scanRpiSessionFiles(root)
    .then((files) => {
      state.files = files;
      state.at = Date.now();
      return files;
    })
    .finally(() => {
      if (state.inflight === scan) state.inflight = null;
    });
  state.inflight = scan;
  return scan;
}

/** 消息正文：rpi 与 pi 一样可能是字符串，也可能是内容片段数组。 */
function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const text = (part as { text?: unknown }).text;
    if (typeof text === "string") parts.push(text);
  }
  return parts.join(" ");
}

export async function readRpiSessionInfoFromDisk(
  ref: RpiSessionFileRef,
): Promise<SessionInfo | null> {
  let header: { id?: string; cwd?: string; createdAt?: number } | null = null;
  let firstMessage = "";
  let userMessageCount = 0;
  /** 任何 message entry（含 assistant）：用来判定"只有 header 的空壳"。 */
  let messageEntries = 0;

  const stream = createReadStream(ref.path, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      if (!header) {
        if (!HEADER_RE.test(line)) return null; // 不是 v4 会话（例如帧日志）
        const parsed = JSON.parse(line) as Record<string, unknown>;
        header = {
          id: typeof parsed.id === "string" ? parsed.id : undefined,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
          createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : undefined,
        };
        continue;
      }
      if (!ENTRY_RE.test(line)) continue;
      // 非 user 的 entry 只计数，不必 JSON.parse（空壳判定要看总数）。
      if (!USER_RE.test(line)) {
        messageEntries += 1;
        continue;
      }
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // 半写入的行：跳过
      }
      if (entry.type !== "message") continue;
      messageEntries += 1;
      const message = entry.message;
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      if (record.role !== "user") continue;
      userMessageCount += 1;
      if (!firstMessage) firstMessage = messageText(record).trim();
    }
  } catch {
    return null;
  } finally {
    reader.close();
    stream.destroy();
  }

  if (!header) return null;
  /**
   * 只有 header、一条 entry 都没有：换基座失败 / 连续开标签留下的空壳。
   * 它们永远不会有内容，却会在侧栏里显示成 "(no messages)" 一直占位。
   */
  if (messageEntries === 0) return null;
  const id = header.id ?? basename(ref.path).replace(/^.*_/, "").replace(/\.jsonl$/, "");
  if (!id) return null;
  return {
    path: ref.path,
    id,
    cwd: header.cwd ?? "",
    created: new Date(header.createdAt ?? ref.mtimeMs).toISOString(),
    modified: new Date(ref.mtimeMs).toISOString(),
    messageCount: userMessageCount,
    firstMessage: firstMessage || "(no messages)",
    runtime: "rpi",
  };
}

export async function readRpiSessionInfoCached(
  ref: RpiSessionFileRef,
): Promise<SessionInfo | null> {
  const cache = infoCache();
  const hit = cache.get(ref.path);
  if (hit && hit.mtimeMs === ref.mtimeMs && hit.size === ref.size) return hit.info;
  const info = await readRpiSessionInfoFromDisk(ref);
  // 半写入时沿用上一次结果：否则会话会从侧栏闪一下再回来。
  const stable = info ?? hit?.info ?? null;
  cache.set(ref.path, { mtimeMs: ref.mtimeMs, size: ref.size, info: stable });
  if (cache.size > INFO_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return stable;
}
