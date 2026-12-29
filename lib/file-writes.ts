/**
 * 会话内工具写盘的归属日志 —— 撤回时只回滚「这一个对话改的那几行」。
 *
 * 为什么不用「整文件写回快照」：同一 checkout 里可能同时有别的会话在改同一个项目，
 * 整份覆盖会把别人的未提交改动一起抹掉。这里给每次 edit/write 记一条
 * {sessionId, turnId, path, before, after}，撤回时只把本回合的 before→after 反打
 * 到当前文件上（三方合并），别人的改动只有撞到同一行才会冲突并被跳过。
 *
 * 存储：agent 目录下 file-writes/（blobs 内容寻址 + 每会话一个 jsonl）。
 * snap 的 bash 写盘（sed -i / 重定向）拦不到，留给 git 快照那条老路兜底。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

export interface FileWriteRecord {
  sessionId: string;
  /** 本轮第一条 user 消息的 entry id —— 归属主键。 */
  turnId: string | null;
  /** 该 user 消息的 parentId（= 发消息时的 leaf，与 checkpoint 的 leafId 对齐）。 */
  parentLeaf: string | null;
  path: string;
  /** sha256；null = 写之前文件不存在。 */
  before: string | null;
  /** sha256；null = 写之后文件被删。 */
  after: string | null;
  tool: string;
  at: number;
}

export interface AttributedRollbackEntry {
  path: string;
  before: string | null;
  after: string | null;
}

export interface AttributedRollbackResult {
  restored: string[];
  removed: string[];
  skipped: { path: string; reason: string }[];
}

const MAX_LOG_BYTES = 8 * 1024 * 1024;
const KEEP_LINES_ON_PRUNE = 500;

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function baseDir(): string {
  return join(agentDir(), "file-writes");
}

function blobsDir(): string {
  return join(baseDir(), "blobs");
}

function logPath(sessionId: string): string {
  return join(baseDir(), `${sessionId.replace(/[^a-zA-Z0-9._-]/gu, "_")}.jsonl`);
}

export function hashContent(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function storeBlob(content: Buffer): string {
  const hash = hashContent(content);
  const target = join(blobsDir(), hash);
  if (!existsSync(target)) {
    mkdirSync(blobsDir(), { recursive: true });
    writeFileSync(target, content);
  }
  return hash;
}

export function readBlob(hash: string): Buffer | null {
  try {
    return readFileSync(join(blobsDir(), hash));
  } catch {
    return null;
  }
}

/** 记一次工具写盘；内容没变就不记。同步实现：扩展钩子里不能等。 */
export function recordFileWrite(input: {
  sessionId: string;
  turnId: string | null;
  parentLeaf: string | null;
  tool: string;
  path: string;
  before: Buffer | null;
  after: Buffer | null;
}): boolean {
  const before = input.before;
  if (
    (before === null && input.after === null) ||
    (before !== null && input.after !== null && before.equals(input.after))
  ) {
    return false;
  }
  const record: FileWriteRecord = {
    sessionId: input.sessionId,
    turnId: input.turnId,
    parentLeaf: input.parentLeaf,
    path: resolve(input.path),
    before: before === null ? null : storeBlob(before),
    after: input.after === null ? null : storeBlob(input.after),
    tool: input.tool,
    at: Date.now(),
  };
  const file = logPath(input.sessionId);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
  pruneLog(file);
  return true;
}

function pruneLog(file: string): void {
  try {
    if (statSync(file).size <= MAX_LOG_BYTES) return;
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(file, `${lines.slice(-KEEP_LINES_ON_PRUNE).join("\n")}\n`, "utf8");
  } catch {
    /* 日志清理失败不影响写入 */
  }
}

export function readFileWrites(sessionId: string): FileWriteRecord[] {
  let text = "";
  try {
    text = readFileSync(logPath(sessionId), "utf8");
  } catch {
    return [];
  }
  const records: FileWriteRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as FileWriteRecord;
      if (parsed && typeof parsed.path === "string") records.push(parsed);
    } catch {
      /* 半截行（进程被杀时正在写）跳过 */
    }
  }
  return records;
}

/**
 * 找出「这一轮」的写盘记录：每个路径只取第一条的 before 和最后一条的 after。
 * 没有记录返回 null（调用方退回旧的 git 快照回滚）。
 */
export function findAttributedRollback(input: {
  sessionId: string;
  leafId: string | null;
  cwd: string;
  chain?: readonly string[];
}): AttributedRollbackEntry[] | null {
  // chain[0] 就是被撤回的那条消息本身（= 本轮的 turnId）。祖先链只用于兜底找
  // 快照；拿整条链匹配归属会把之前每一轮的改动一起反打，第二次回滚就无事可做。
  const turnKey = input.chain?.[0] || input.leafId;
  const records = readFileWrites(input.sessionId).filter((record) => {
    if (record.turnId && record.turnId === turnKey) return true;
    if (record.parentLeaf && record.parentLeaf === turnKey) return true;
    return false;
  });
  if (records.length === 0) return null;
  const root = resolve(input.cwd);
  const byPath = new Map<string, AttributedRollbackEntry>();
  for (const record of records) {
    const path = resolve(record.path);
    if (path !== root && !path.startsWith(root + sep)) continue;
    const existing = byPath.get(path);
    if (existing) existing.after = record.after;
    else byPath.set(path, { path, before: record.before, after: record.after });
  }
  return [...byPath.values()];
}

function bytesEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

async function reverseMerge(
  current: Buffer,
  after: Buffer,
  before: Buffer,
): Promise<{ ok: true; content: Buffer } | { ok: false; reason: string }> {
  const dir = mkdtempSync(join(tmpdir(), "piforge-write-undo-"));
  try {
    const cur = join(dir, "current");
    const base = join(dir, "after");
    const other = join(dir, "before");
    writeFileSync(cur, current);
    writeFileSync(base, after);
    writeFileSync(other, before);
    const result = await new Promise<{ code: number; out: Buffer }>((done) => {
      const child = spawn("git", ["merge-file", "-p", cur, base, other], { cwd: dir });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", () => done({ code: -1, out: Buffer.alloc(0) }));
      child.on("close", (code) => done({ code: code ?? -1, out: Buffer.concat(chunks) }));
    });
    if (result.code === 0) return { ok: true, content: result.out };
    if (result.code > 0) return { ok: false, reason: `conflict(${result.code})` };
    return { ok: false, reason: "merge-failed" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function applyAttributedRollback(
  cwd: string,
  entries: readonly AttributedRollbackEntry[],
): Promise<AttributedRollbackResult> {
  const root = resolve(cwd);
  const restored: string[] = [];
  const removed: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  for (const entry of entries) {
    const shown = relative(root, entry.path) || entry.path;
    const before = entry.before ? readBlob(entry.before) : null;
    const after = entry.after ? readBlob(entry.after) : null;
    if (entry.before && before === null) {
      skipped.push({ path: shown, reason: "missing-blob" });
      continue;
    }
    if (entry.after && after === null) {
      skipped.push({ path: shown, reason: "missing-blob" });
      continue;
    }
    let current: Buffer | null = null;
    try {
      current = readFileSync(entry.path);
    } catch {
      current = null;
    }
    // 本回合新建的文件：当前还是当时那份才删
    if (before === null && after !== null) {
      if (bytesEqual(current, after)) {
        rmSync(entry.path, { force: true });
        removed.push(shown);
      } else {
        skipped.push({ path: shown, reason: current === null ? "already-gone" : "changed-by-others" });
      }
      continue;
    }
    // 本回合删掉的文件：当前确实没有才写回
    if (before !== null && after === null) {
      if (current === null) {
        mkdirSync(dirname(entry.path), { recursive: true });
        writeFileSync(entry.path, before);
        restored.push(shown);
      } else {
        skipped.push({ path: shown, reason: "recreated-by-others" });
      }
      continue;
    }
    if (before === null || after === null) continue;
    if (current === null) {
      mkdirSync(dirname(entry.path), { recursive: true });
      writeFileSync(entry.path, before);
      restored.push(shown);
      continue;
    }
    if (bytesEqual(current, after)) {
      writeFileSync(entry.path, before);
      restored.push(shown);
      continue;
    }
    const merged = await reverseMerge(current, after, before);
    if (!merged.ok) {
      skipped.push({ path: shown, reason: merged.reason });
      continue;
    }
    if (bytesEqual(merged.content, current)) {
      skipped.push({ path: shown, reason: "nothing-to-undo" });
      continue;
    }
    writeFileSync(entry.path, merged.content);
    restored.push(shown);
  }
  return { restored, removed, skipped };
}
