/**
 * 交付对账的 git 一侧：一条提交到底改过哪些文件。
 *
 * 为什么单独一层：lib/collab/review.ts 的 auditDelivery 是纯判定（规则能被 node:test
 * 锁住、不碰进程），而「改过哪些文件」只能问 git。取数这一层只干一件事 —— 起一次
 * git、把 stdout 切成路径数组。
 *
 * 判据用 `git show --name-only --format=`：它给的是这次提交自己 的改动，不会像
 * `git status` 那样把旁边正在写的别人的改动也算进来 —— 多席位共用一个 checkout 时，
 * 那正是最容易误判的情形。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BoardEntry } from "../contract/domains/board.ts";
import type { CommitFact } from "../lib/collab/delivery-scribe.ts";
import { auditDelivery, type DeliveryAudit } from "../lib/collab/review.ts";

const run = promisify(execFile);
/** 取数超时：git 如果卡住，会把整个派活轮次挂死 —— 卡住比失败更糟。 */
const GIT_TIMEOUT_MS = 15_000;

export function parseNameOnly(stdout: string): string[] {
  const seen = new Set<string>();
  for (const line of stdout.split("\n")) {
    const path = line.trim();
    if (!path) continue;
    seen.add(path.replace(/\\/g, "/"));
  }
  return [...seen];
}

export type GitFilesResult = { ok: true; files: string[] } | { ok: false; reason: string };

/** 这条提交改过的文件。读不到时返回原因，不抛。 */
export async function gitShowFiles(cwd: string, commit: string): Promise<GitFilesResult> {
  const sha = commit.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return { ok: false, reason: "不是合法的 commit sha：" + commit };
  }
  try {
    const { stdout } = await run("git", ["show", "--name-only", "--format=", sha], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, files: parseNameOnly(stdout) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 时间窗内的提交事实：sha、提交时刻、message 全文（trailer 从 message 里认）。
 *
 * 判据用 `git log --since` 而不是 `git status`：正在写、还没提交的改动不属于任何交付，
 * 而且多席位共用一个 checkout 时 status 里混着别人的活。
 */
export async function gitCommitsSince(cwd: string, sinceMs: number, limit = 40): Promise<CommitFact[]> {
  const since = new Date(Math.max(0, sinceMs)).toISOString();
  try {
    const { stdout } = await run(
      "git",
      ["log", "--since=" + since, "-n", String(limit), "--format=%H%x1f%ct%x1f%B%x1e"],
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    return parseCommitLog(stdout);
  } catch {
    /* 不是仓库 / git 不在 PATH / 超时：都当成"没有提交"。取数失败不许把收尾搞挂。 */
    return [];
  }
}

/** `%H\x1f%ct\x1f%B\x1e` 的解析（单位分隔符选 0x1f/0x1e：commit message 里不会出现）。 */
export function parseCommitLog(stdout: string): CommitFact[] {
  const out: CommitFact[] = [];
  for (const record of stdout.split("\u001e")) {
    const trimmed = record.replace(/^\n+/, "");
    if (!trimmed) continue;
    const [sha, seconds, message] = trimmed.split("\u001f");
    if (!sha || !seconds) continue;
    out.push({ sha: sha.trim(), at: Number(seconds) * 1000, message: message ?? "" });
  }
  return out;
}

/**
 * 一条黑板记录 → 交付核对结论。
 *
 * 证据（commit / verify）来自黑板，实际改动来自 git，两边在这里合流；判定本身仍在
 * lib/collab/review.ts。没有 commit 锚点时不去问 git —— 只报 verify 的交付本来就没有
 * 可对账的 diff。
 */
export async function auditCommittedDelivery(input: {
  cwd: string;
  entry: Pick<BoardEntry, "refs">;
  declared?: readonly string[] | undefined;
}): Promise<DeliveryAudit & { gitError?: string }> {
  const probe = auditDelivery({ entry: input.entry, declared: input.declared });
  if (probe.commits.length === 0) return probe;
  /** 一次派活分几次提交时合并对账：任何一个文件越界都算越界。 */
  const changed: string[] = [];
  let gitError: string | undefined;
  for (const commit of probe.commits) {
    const result = await gitShowFiles(input.cwd, commit);
    if (result.ok) changed.push(...result.files);
    else gitError = result.reason;
  }
  if (changed.length === 0) return gitError ? { ...probe, gitError } : probe;
  const merged = auditDelivery({ entry: input.entry, declared: input.declared, changed });
  return gitError ? { ...merged, gitError } : merged;
}
