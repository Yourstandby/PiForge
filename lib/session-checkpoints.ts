/**
 * 撤回时的文件回滚：每轮提问前给工作区拍一张"记住这里"的快照。
 *
 * 会话撤回只移动 leaf，磁盘上的文件不会自己退回去。这里补上另一半：
 *   capture  —— 发消息前把「已跟踪改动 + 未跟踪文件」拍成一个 commit，
 *               挂在 refs/piforge/checkpoints/<id>（ref 钉住，不会被 gc 掉）。
 *               全程用临时 index，**不碰用户的 index 与工作区**。
 *   plan     —— 算出「回到那张快照」要对哪些路径做什么：内容不同/被删的要写回，
 *               快照之后才出现的要删掉。
 *   apply    —— 按计划写回（`git show <commit>:<path>` 读内容）与删除。
 *
 * 与 scripts/session-checkpoint.mjs 同一套 ref 约定，但那边是命令行（同步 spawn），
 * 这里是请求路径上的异步实现；manifest 存在 agent 目录，不往用户仓库里丢文件。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { homedir } from "node:os";
import { gitEnv } from "./git-worktree.ts";
import { writeFileAtomic } from "./atomic-write.ts";

export const CHECKPOINT_REF_PREFIX = "refs/piforge/checkpoints/";
/** 每个会话留多少张快照：够撤回最近几十轮，又不至于把 refs 撑爆。 */
const MAX_CHECKPOINTS_PER_SESSION = 60;

/**
 * 快照的两种用途：
 *   turn        —— 发消息前拍的，撤回时回到这里（按 leaf 匹配）。
 *   pre-restore —— 执行文件回滚**之前**拍的当前工作区，用于「撤销回滚」。
 * 两者混在同一份 manifest 里，但按 leaf 找快照时只能用 turn，否则撤销回滚
 * 那张会把回头撤回要用的快照顶掉。
 */
export type CheckpointKind = "turn" | "pre-restore";

export interface SessionCheckpoint {
  id: string;
  /** 拍快照时会话停在的 leaf：撤回它的下一条消息时，这就是「回到这里」。 */
  leafId: string | null;
  commit: string;
  createdAt: number;
  /** 当时有多少个未提交文件（0 = 工作区干净，回滚没有意义）。 */
  dirtyFiles: number;
  /** 缺省（老 manifest 里没有这个字段）= turn。 */
  kind: CheckpointKind;
  /** pre-restore 专属：它拍的是「正准备回滚到哪张快照」时的工作区。 */
  forCheckpoint?: string;
}

export interface CheckpointStore {
  sessionId: string;
  cwd: string;
  entries: SessionCheckpoint[];
}

export interface RestorePlan {
  commit: string;
  /** 写回快照内容 / 恢复被删掉的路径。 */
  restore: string[];
  /** 快照时不存在的路径（本轮新建）→ 删掉才算回到原状。 */
  remove: string[];
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function git(args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; buffer?: boolean }): Promise<GitResult & { buffer?: Buffer }> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      args,
      {
        cwd: options.cwd,
        windowsHide: true,
        encoding: options.buffer ? "buffer" : "utf8",
        env: options.env ?? gitEnv(),
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolvePromise({
          code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          ...(options.buffer ? { buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0) } : {}),
        });
      },
    );
  });
}

/** 仓库根目录；不是 git 仓库时返回 null（调用方直接跳过快照）。 */
export async function resolveRepoRoot(cwd: string): Promise<string | null> {
  const result = await git(["rev-parse", "--show-toplevel"], { cwd });
  const root = result.stdout.trim();
  return result.code === 0 && root ? normalize(root) : null;
}

/**
 * agent 目录（= ~/.pi/agent，或被 PI_CODING_AGENT_DIR / --agent-dir 搬走的位置）。
 *
 * 不直接 import SDK 的 getAgentDir：这个模块要能在纯 node 测试里跑，而 SDK 的
 * package.json 没有可用的 exports main，一 import 测试就炸。约定与 SDK 一致。
 */
function agentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) return envDir.startsWith("~") ? join(homedir(), envDir.slice(1)) : envDir;
  return join(homedir(), ".pi", "agent");
}

function storeDir(): string {
  // 测试要能把它指到临时目录，否则每跑一次测试就往用户 agent 目录里写一堆 manifest。
  const override = process.env.PIFORGE_SESSION_CHECKPOINT_DIR?.trim();
  return override || join(agentDir(), "session-checkpoints");
}

function storePath(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(storeDir(), `${safe}.json`);
}

export function readCheckpointStore(sessionId: string): CheckpointStore {
  const file = storePath(sessionId);
  if (!existsSync(file)) return { sessionId, cwd: "", entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CheckpointStore;
    return {
      sessionId,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    };
  } catch {
    // 坏文件当空store：快照是"可选加分项"，不能因为读失败把撤回挡掉。
    return { sessionId, cwd: "", entries: [] };
  }
}

function writeStore(store: CheckpointStore): void {
  mkdirSync(storeDir(), { recursive: true });
  writeFileAtomic(
    storePath(store.sessionId),
    `${JSON.stringify(
      { ...store, entries: store.entries.slice(-MAX_CHECKPOINTS_PER_SESSION) },
      null,
      2,
    )}\n`,
  );
}

function newCheckpointId(now: number): string {
  return `ck-${now}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 拍一张快照并登记到会话的 manifest。
 *
 * 返回 null = 这次没有必要/不可能拍（不是 git 仓库、工作区干净到没有东西可回滚、
 * git 报错）。撤回照常工作，只是不会出现「回滚文件」。
 */
export async function captureSessionCheckpoint(input: {
  sessionId: string;
  cwd: string;
  leafId: string | null;
  kind?: CheckpointKind;
  forCheckpoint?: string;
}): Promise<SessionCheckpoint | null> {
  const kind = input.kind ?? "turn";
  const root = await resolveRepoRoot(input.cwd);
  if (!root) return null;
  // 工作区必须真的有改动：干净工作区拍下来等于 HEAD，回滚时无事可做。
  const status = await git(["status", "--porcelain"], { cwd: root });
  if (status.code !== 0) return null;
  const dirtyFiles = status.stdout.split("\n").filter((line) => line.trim()).length;
  // 干净工作区也要拍：这一轮模型会改/新建文件，撤回时要靠它还原回 HEAD。

  const hasHead = (await git(["rev-parse", "--verify", "HEAD"], { cwd: root })).code === 0;
  const head = hasHead ? (await git(["rev-parse", "HEAD"], { cwd: root })).stdout.trim() : "";
  const now = Date.now();
  const id = newCheckpointId(now);
  const indexDir = await mkdtemp(join(tmpdir(), "piforge-session-ckpt-"));
  const env: NodeJS.ProcessEnv = {
    ...gitEnv(),
    GIT_INDEX_FILE: join(indexDir, "index"),
    // 这些 commit 是合成的：用户没配 git 身份时也必须能写出来。
    GIT_AUTHOR_NAME: "PiForge",
    GIT_AUTHOR_EMAIL: "checkpoint@piforge.local",
    GIT_COMMITTER_NAME: "PiForge",
    GIT_COMMITTER_EMAIL: "checkpoint@piforge.local",
  };
  try {
    const readTree = await git(["read-tree", hasHead ? "HEAD" : "--empty"], { cwd: root, env });
    if (readTree.code !== 0) return null;
    const add = await git(["add", "-A"], { cwd: root, env });
    if (add.code !== 0) return null;
    const tree = await git(["write-tree"], { cwd: root, env });
    if (tree.code !== 0) return null;
    const commit = await git(
      [
        "commit-tree",
        tree.stdout.trim(),
        "-m",
        `piforge session checkpoint ${id}`,
        ...(hasHead ? ["-p", head] : []),
      ],
      { cwd: root, env },
    );
    if (commit.code !== 0) return null;
    const sha = commit.stdout.trim();
    const pinned = await git(["update-ref", `${CHECKPOINT_REF_PREFIX}${id}`, sha], { cwd: root });
    if (pinned.code !== 0) return null;

    const store = readCheckpointStore(input.sessionId);
    const entry: SessionCheckpoint = {
      id,
      leafId: input.leafId,
      commit: sha,
      createdAt: now,
      dirtyFiles,
      kind,
      ...(input.forCheckpoint ? { forCheckpoint: input.forCheckpoint } : {}),
    };
    writeStore({
      sessionId: input.sessionId,
      cwd: root,
      entries: [...store.entries, entry],
    });
    return entry;
  } finally {
    await rm(indexDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

export function checkpointKind(entry: SessionCheckpoint): CheckpointKind {
  return entry.kind === "pre-restore" ? "pre-restore" : "turn";
}

/**
 * 撤回这条消息时该用哪张快照：leaf 精确对上，且只认 turn 快照。
 * 「撤销回滚」拍的 pre-restore 快照同样是这个 leaf，混淆进来会让下一次撤回
 * 回滚到"上次回滚前"的状态。
 */
export function findCheckpointForLeaf(
  store: CheckpointStore,
  leafId: string | null,
  chain: readonly string[] = [],
): SessionCheckpoint | null {
  const ids = new Set<string>();
  if (leafId !== null) ids.add(leafId);
  for (const id of chain) if (id) ids.add(id);
  for (let index = store.entries.length - 1; index >= 0; index -= 1) {
    const entry = store.entries[index];
    if (checkpointKind(entry) !== "turn") continue;
    if (entry.leafId === leafId) return entry;
    if (entry.leafId !== null && ids.has(entry.leafId)) return entry;
  }
  return null;
}

/** 按 id 取快照（撤销回滚用）。只认这份 manifest 里登记过的 id —— 不接受外部 commit。 */
export function findCheckpointById(
  store: CheckpointStore,
  id: string,
): SessionCheckpoint | null {
  for (let index = store.entries.length - 1; index >= 0; index -= 1) {
    if (store.entries[index].id === id) return store.entries[index];
  }
  return null;
}

/** 解析 `git diff --name-status` 的输出（TAB 分隔，--no-renames）。 */
export function parseNameStatus(stdout: string): { restore: string[]; added: string[] } {
  const restore: string[] = [];
  const added: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed) continue;
    const [status, ...rest] = trimmed.split("\t");
    const path = rest.join("\t").trim();
    if (!path || !status) continue;
    // A = 快照之后才被跟踪/创建；其余（M/D/T）都意味着"和快照不一样"。
    if (status.startsWith("A")) added.push(path);
    else restore.push(path);
  }
  return { restore, added };
}

/** 快照与当前工作区的差异 → 回滚计划（纯计算部分单独可测）。 */
export function buildRestorePlan(input: {
  commit: string;
  nameStatus: string;
  untrackedNow: readonly string[];
  treeFiles: readonly string[];
}): RestorePlan {
  const { restore, added } = parseNameStatus(input.nameStatus);
  const treeSet = new Set(input.treeFiles);
  const restored = new Set(restore);
  const removed = new Set(added);
  for (const path of input.untrackedNow) {
    // 快照里有的未跟踪文件 = 当时就存在 → 内容可能被改过，覆盖回快照；
    // 快照里没有的 = 这一轮新建 → 删掉。
    if (treeSet.has(path)) restored.add(path);
    else removed.add(path);
  }
  return {
    commit: input.commit,
    restore: [...restored].filter((path) => !removed.has(path)).sort(),
    remove: [...removed].sort(),
  };
}

function isSafeRepoPath(path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  const normalized = normalize(path);
  return !normalized.startsWith("..") && relative(".", normalized) === normalized;
}

export async function planRestore(cwd: string, commit: string): Promise<RestorePlan> {
  const root = await resolveRepoRoot(cwd);
  if (!root) throw new Error("Not a git repository");
  const exists = await git(["cat-file", "-e", `${commit}^{commit}`], { cwd: root });
  if (exists.code !== 0) throw new Error("Checkpoint commit is gone (pruned)");
  const nameStatus = await git(["diff", "--name-status", "--no-renames", commit, "--"], { cwd: root });
  const untracked = await git(["ls-files", "--others", "--exclude-standard"], { cwd: root });
  const treeFiles = await git(["ls-tree", "-r", "--name-only", commit], { cwd: root });
  return buildRestorePlan({
    commit,
    nameStatus: nameStatus.stdout,
    untrackedNow: untracked.stdout.split("\n").filter(Boolean),
    treeFiles: treeFiles.stdout.split("\n").filter(Boolean),
  });
}

export interface RestoreResult {
  restored: string[];
  removed: string[];
  failed: Array<{ path: string; error: string }>;
}

export async function applyRestore(cwd: string, plan: RestorePlan): Promise<RestoreResult> {
  const root = await resolveRepoRoot(cwd);
  if (!root) throw new Error("Not a git repository");
  const restored: string[] = [];
  const removed: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];

  for (const path of plan.restore) {
    if (!isSafeRepoPath(path)) {
      failed.push({ path, error: "unsafe path" });
      continue;
    }
    const blob = await git(["show", `${plan.commit}:${path}`], { cwd: root, buffer: true });
    if (blob.code !== 0 || !blob.buffer) {
      failed.push({ path, error: blob.stderr.trim() || "git show failed" });
      continue;
    }
    try {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, blob.buffer);
      restored.push(path);
    } catch (error) {
      failed.push({ path, error: error instanceof Error ? error.message : String(error) });
    }
  }

  for (const path of plan.remove) {
    if (!isSafeRepoPath(path)) {
      failed.push({ path, error: "unsafe path" });
      continue;
    }
    try {
      unlinkSync(join(root, path));
      removed.push(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // 已经不在盘上 = 目标状态已经达成，不算失败。
      if (code === "ENOENT") removed.push(path);
      else failed.push({ path, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return { restored, removed, failed };
}
