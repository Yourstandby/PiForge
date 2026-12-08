/**
 * 归属层的数据采集（IO 侧）——判定本身在 `session-attribution.ts` 的纯函数里。
 *
 * 三份输入，三种来源，都必须"不新增真相源"：
 *   1. 本会话 / 其他账户写过哪些文件 → 会话 JSONL 里 `toolCall.arguments.path`
 *      （会话文件本来就是写入的完整记录；子 agent 是 in-memory，所以只覆盖落盘的会话）。
 *   2. 会话开始前就脏的路径 → 最早那张 turn 快照对它父提交的 diff
 *      （快照 commit 的 parent 就是当时的 HEAD，见 captureSessionCheckpoint）。
 *   3. 工作区当前变了什么 → 由调用方注入（`readGitStatus`），这个模块不碰它自己的
 *      worker 缓存与 TTL。
 *
 * 增量读：长会话的 JSONL 会有几 MB，3s 的 status 周期里不能全量重扫。按文件记
 * 已消费的字节 offset，只解析完整行；文件被截断/重写（size < offset）则从头再来。
 */
import { closeSync, openSync, readSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";

import { getSessionsDir } from "./agent-dir.ts";
import { readCheckpointStore } from "../lib/session-checkpoints.ts";
import { parsePorcelainZ } from "../lib/git-status.ts";
import {
  attributeChanges,
  summarizeAttribution,
  toRepoRelative,
  type AttributedPath,
  type AttributionAccount,
  type AttributionSummary,
} from "./session-attribution.ts";

/** 会产生文件写入的工具名。新增写类工具时只改这里。 */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multiedit",
  "write_file",
  "edit_file",
  "create_file",
]);

/** 会话 header 是一行小 JSON（与 session-cwds 同一口径）。 */
const HEADER_BYTES = 8 * 1024;

function pickPath(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * 从一条 JSONL 记录里取写入路径。导出是为了用 fixture 直接测格式兼容：
 * 磁盘格式是 `arguments`，前端归一后是 `input`，工具不同键也不同。
 */
export function writtenPathsFromEntry(entry: unknown): string[] {
  if (!entry || typeof entry !== "object") return [];
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || !record.message || typeof record.message !== "object") return [];
  const content = (record.message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];

  const out: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as { type?: unknown; name?: unknown; arguments?: unknown; input?: unknown };
    if (block.type !== "toolCall") continue;
    if (typeof block.name !== "string" || !WRITE_TOOL_NAMES.has(block.name)) continue;
    const args = (block.arguments ?? block.input) as Record<string, unknown> | undefined;
    if (!args || typeof args !== "object") continue;
    for (const candidate of [args.path, args.file_path, args.filePath, args.file, args.target]) {
      const picked = pickPath(candidate);
      if (picked) out.push(picked);
    }
    if (Array.isArray(args.edits)) {
      for (const edit of args.edits) {
        if (edit && typeof edit === "object") {
          const picked = pickPath((edit as { path?: unknown }).path);
          if (picked) out.push(picked);
        }
      }
    }
  }
  return out;
}

/** 会话文件路径（按 header 的 id 匹配；与 SDK 的 slug 目录约定无关）。 */
export function findSessionFile(sessionId: string, sessionsRoot = getSessionsDir()): string | null {
  if (!sessionId) return null;
  let dirNames: string[];
  try {
    dirNames = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const name of dirNames) {
    const dir = path.join(sessionsRoot, name);
    let files: string[];
    try {
      files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const full = path.join(dir, file);
      if (readHeader(full).id === sessionId) return full;
    }
  }
  return null;
}

function readHeader(file: string): { id: string | null; cwd: string | null } {
  let handle: number | undefined;
  try {
    handle = openSync(file, "r");
    const buffer = Buffer.allocUnsafe(HEADER_BYTES);
    const bytesRead = readSync(handle, buffer, 0, HEADER_BYTES, 0);
    if (bytesRead === 0) return { id: null, cwd: null };
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    const header = JSON.parse(newline === -1 ? text : text.slice(0, newline)) as { id?: unknown; cwd?: unknown };
    return {
      id: typeof header.id === "string" ? header.id : null,
      cwd: typeof header.cwd === "string" && header.cwd ? header.cwd : null,
    };
  } catch {
    return { id: null, cwd: null };
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

interface WrittenCache {
  offset: number;
  paths: Set<string>;
}

const writtenCache = new Map<string, WrittenCache>();

/** 测试用：丢掉增量缓存（同一个文件被复用成新内容时必须清）。 */
export function resetWrittenCacheForTest(): void {
  writtenCache.clear();
}

/** 增量读出该会话写过（工具参数里出现过）的原始路径，未做仓库相对化。 */
export function collectWrittenPaths(sessionFile: string): string[] {
  const cached = writtenCache.get(sessionFile) ?? { offset: 0, paths: new Set<string>() };
  let { offset } = cached;
  const paths = cached.paths;

  let size: number;
  try {
    size = statSync(sessionFile).size;
  } catch {
    return [...paths];
  }
  if (size < offset) {
    // 文件被重写或换了内容：之前的解析结果不再成立。
    offset = 0;
    paths.clear();
  }
  if (size > offset) {
    const length = size - offset;
    const buffer = Buffer.allocUnsafe(length);
    const handle = openSync(sessionFile, "r");
    try {
      readSync(handle, buffer, 0, length, offset);
    } finally {
      closeSync(handle);
    }
    const text = buffer.toString("utf8");
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline !== -1) {
      const complete = text.slice(0, lastNewline + 1);
      offset += Buffer.byteLength(complete, "utf8");
      for (const line of complete.split("\n")) {
        if (!line.trim()) continue;
        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        for (const raw of writtenPathsFromEntry(entry)) paths.add(raw);
      }
    }
  }
  writtenCache.set(sessionFile, { offset, paths });
  return [...paths];
}

export interface BaselinePreexisting {
  /** 最早那张 turn 快照的 commit；null = 该会话没有基线（开始时工作区干净，或还没拍过）。 */
  baselineCommit: string | null;
  /** 仓库相对路径：会话开始前就已经脏的文件。 */
  paths: string[];
}

/**
 * 两个路径是否指同一处。
 *
 * 只比 resolve 不够：Windows 上 git 回显的是长路径（`C:\Users\Luo Wei\...`），
 * 而 os.tmpdir() 可能给 8.3 短名（`C:\Users\LUOWEI~1\...`），字面不同却是同一个目录。
 * 所以逐级放宽：字面 → 大小写不敏感 → realpath。
 */
function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  if (left === right) return true;
  const fold = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (process.platform === "win32" && fold(left) === fold(right)) return true;
  try {
    return realpathSync.native(left) === realpathSync.native(right);
  } catch {
    return false;
  }
}

function git(args: string[], cwd: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (error, stdout) => resolve({ code: error ? 1 : 0, stdout: stdout ?? "" }),
    );
  });
}

/**
 * 会话开始前就已脏的路径。
 *
 * 快照 commit 的 parent 是拍摄时的 HEAD，所以 `diff-tree <commit>` 恰好就是
 * "当时工作区相对 HEAD 脏了什么"。没有快照有两种原因（开始时干净 / 还没发过消息），
 * 都返回 null 基线 + 空集合——不猜。
 */
export async function baselinePreexistingRepoPaths(input: {
  repoRoot: string;
  sessionId: string;
}): Promise<BaselinePreexisting> {
  const store = readCheckpointStore(input.sessionId);
  const turns = store.entries.filter((entry) => (entry.kind ?? "turn") === "turn");
  if (turns.length === 0) return { baselineCommit: null, paths: [] };
  const earliest = turns.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b));
  if (store.cwd && !samePath(store.cwd, input.repoRoot)) {
    // 会话换了仓库：那张快照描述的是另一棵树，不能拿来当这棵树的基线。
    return { baselineCommit: null, paths: [] };
  }
  const diff = await git(["diff-tree", "-r", "--name-only", "--no-commit-id", earliest.commit], input.repoRoot);
  if (diff.code !== 0) return { baselineCommit: null, paths: [] };
  const paths = diff.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { baselineCommit: earliest.commit, paths };
}

/**
 * 把一份原始写入路径清单转成仓库相对路径（去重、丢弃仓库外的）。
 *
 * 工具参数里的 path 可能是绝对路径、可能相对 cwd 也可能是子目录相对，所以这里
 * 只能做"能归到本仓库的都收下"，归不到的丢弃——宁缺勿错。
 */
export function relativizeWrites(input: {
  repoRoot: string;
  cwd: string;
  writes: string[];
  caseInsensitive?: boolean;
}): string[] {
  const out = new Set<string>();
  for (const write of input.writes) {
    const candidates: string[] = [];
    if (path.isAbsolute(write)) candidates.push(write);
    else {
      candidates.push(path.resolve(input.cwd, write));
      candidates.push(path.resolve(input.repoRoot, write));
    }
    for (const candidate of candidates) {
      const relative = toRepoRelative(input.repoRoot, candidate, { caseInsensitive: input.caseInsensitive });
      if (relative) {
        out.add(relative);
        break;
      }
    }
  }
  return [...out];
}

/** 一个会话落在这个仓库上的账户视图；不是该会话的文件则 claimed 为空。 */
export async function collectSessionAccount(input: {
  repoRoot: string;
  cwd: string;
  sessionId: string;
  name: string;
  kind: AttributionAccount["kind"];
  caseInsensitive?: boolean;
}): Promise<{ account: AttributionAccount; baseline: BaselinePreexisting }> {
  const file = findSessionFile(input.sessionId);
  const writes = file ? collectWrittenPaths(file) : [];
  const claimed = relativizeWrites({
    repoRoot: input.repoRoot,
    cwd: input.cwd,
    writes,
    ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
  });
  const baseline = await baselinePreexistingRepoPaths({ repoRoot: input.repoRoot, sessionId: input.sessionId });
  return { account: { name: input.name, kind: input.kind, claimed }, baseline };
}

/** 仓库根目录；不是 git 仓库时返回 null。 */
export async function repoRootFor(cwd: string): Promise<string | null> {
  const result = await git(["rev-parse", "--show-toplevel"], cwd);
  const root = result.stdout.trim();
  return result.code === 0 && root ? root : null;
}

/** 工作区当前变化的仓库相对路径（一次 git status，不经过 UI 的 worker）。 */
export async function changedPathsInRepo(repoRoot: string): Promise<string[]> {
  const result = await git(["status", "--porcelain=v1", "-z"], repoRoot);
  if (result.code !== 0) return [];
  return parsePorcelainZ(result.stdout).map((entry) => entry.path);
}

export interface RepoSession {
  sessionId: string;
  file: string;
  mtimeMs: number;
}

/**
 * 落在同一个仓库上的其它会话（按文件 mtime 取最近的）。
 *
 * 刻意不 import listRpcSessions：那条链会拉进整个 SDK barrel（首导入约 1.3 s），
 * 而这条路由是文件树刷新时调的。代价是只看落盘的会话——子 agent / 席位是
 * in-memory，不在这里出现（它们走黑板汇总那条路）。
 */
export function recentSessionsInRepo(input: {
  repoRoot: string;
  sessionsRoot?: string;
  withinMs?: number;
  limit?: number;
  caseInsensitive?: boolean;
}): RepoSession[] {
  const sessionsRoot = input.sessionsRoot ?? getSessionsDir();
  const withinMs = input.withinMs ?? 12 * 60 * 60 * 1000;
  const limit = input.limit ?? 8;
  const now = Date.now();
  let dirNames: string[];
  try {
    dirNames = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const found: RepoSession[] = [];
  for (const name of dirNames) {
    const dir = path.join(sessionsRoot, name);
    let files: string[];
    try {
      files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const full = path.join(dir, file);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      if (now - mtimeMs > withinMs) continue;
      const header = readHeader(full);
      if (!header.id || !header.cwd) continue;
      if (!samePath(header.cwd, input.repoRoot)) continue;
      found.push({ sessionId: header.id, file: full, mtimeMs });
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

export interface RepoAttribution {
  repoRoot: string;
  /** 最早那张 turn 快照的 commit；null = 该会话没有基线。 */
  baselineCommit: string | null;
  paths: AttributedPath[];
  summary: AttributionSummary;
}

/**
 * 一个仓库 + 一个会话的完整归属视图。
 *
 * changed 由调用方注入（readGitStatus 的 3s 缓存与 worker 都在那边），
 * others 也只接受路径清单：这个函数只做"拼装 + 判定"，不自己去扫盘。
 */
export async function buildRepoAttribution(input: {
  repoRoot: string;
  cwd: string;
  sessionId: string;
  changed: string[];
  others?: Array<{ sessionId: string; name: string; kind?: AttributionAccount["kind"] }>;
  caseInsensitive?: boolean;
}): Promise<RepoAttribution> {
  const caseInsensitive = input.caseInsensitive ?? process.platform === "win32";
  const me = await collectSessionAccount({
    repoRoot: input.repoRoot,
    cwd: input.cwd,
    sessionId: input.sessionId,
    name: input.sessionId,
    kind: "session",
    caseInsensitive,
  });
  const others = (input.others ?? []).filter((other) => other.sessionId && other.sessionId !== input.sessionId);
  const accounts: AttributionAccount[] = [];
  for (const other of others) {
    const collected = await collectSessionAccount({
      repoRoot: input.repoRoot,
      cwd: input.cwd,
      sessionId: other.sessionId,
      name: other.name,
      kind: other.kind ?? "session",
      caseInsensitive,
    });
    if (collected.account.claimed.length > 0) accounts.push(collected.account);
  }
  const paths = attributeChanges({
    changed: input.changed,
    written: me.account.claimed,
    previous: me.baseline.paths,
    others: accounts,
    caseInsensitive,
  });
  return {
    repoRoot: input.repoRoot,
    baselineCommit: me.baseline.baselineCommit,
    paths,
    summary: summarizeAttribution(paths),
  };
}

/** 读取 JSONL 全部记录（测试与一次性分析用，走增量缓存之外的全量解析）。 */
export function readAllEntries(sessionFile: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(sessionFile, "utf8");
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return out;
}
