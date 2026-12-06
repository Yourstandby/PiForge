/**
 * 把 worker 分支合进 `integration/<taskId>` —— **而不碰主 checkout**。
 *
 * 为什么需要这一层：`mergeOrchestratorBranch` 的语义是"合进 repoRoot 当前所在的
 * 分支"（它自己 `rev-parse --abbrev-ref HEAD` 取目标）。在主仓库里直接调它，效果
 * 就是往你正在干活的那棵树上合 —— 与 Q8 定的「合到 integration/<taskId>，绝不碰
 * 主 checkout」正相反。而"绝不碰"不是洁癖：
 *
 *   - 主 checkout 的 HEAD 一旦在 loop 期间移动，"任务起点"就无法界定，Q7 的
 *     "git 是 WAL"这个类比直接失效；
 *   - 用户在 loop 跑的时候还在里面改文件，冲突会混进他自己的工作区。
 *
 * 做法：给 integration 分支单独开一棵工作树（`~/.pi/integration-worktrees`），
 * 所有合流都在那棵树里做。主 checkout 全程不动一个字节。
 *
 * 这一步刻意不复用 `createGitWorktree`：那个函数负责**建分支 + 打 ownership 标记**，
 * 而这里要的是"把工作树挂到一个**已经存在**的分支上"（多个 worker 陆续合进同一个
 * integration 分支，第二棵树不能再去建同名分支）。所以直接用 git 原语。
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GitRunner } from "../lib/git-worktree.ts";
import { createGitRunner, mergeOrchestratorBranch, MergeBackError } from "./orchestrator-merge.ts";
import { sanitizeBranchName } from "./branch-name.ts";

/** 合流目标分支的规范名。tasksId 会先清洗，避免契约里的手写 id 弄出非法分支名。 */
export function integrationBranchName(taskId: string): string {
  // 先清洗 id 再加前缀：反过来的话 "  " 会被清洗成 "integration"，
  // 于是所有空 id 的任务共用一个分支名。
  const cleaned = sanitizeBranchName(taskId);
  return cleaned ? `integration/${cleaned}` : "integration/unknown";
}

export function defaultIntegrationRoot(): string {
  return join(homedir(), ".pi", "integration-worktrees");
}

export function integrationWorktreePath(root: string, taskId: string): string {
  return join(root, `integration-${sanitizeBranchName(taskId) || "unknown"}`);
}

export type GitLike = GitRunner;

export interface EnsureBranchResult {
  ok: boolean;
  branchName: string;
  created: boolean;
  code: string | null;
  reason: string | null;
}

/** 分支不在就从 HEAD 建一个。已有就什么都不做（不能重置，那会丢掉前面几轮的合流）。 */
export async function ensureIntegrationBranch(input: {
  repoRoot: string;
  taskId: string;
  git?: GitLike;
}): Promise<EnsureBranchResult> {
  const git = input.git ?? createGitRunner;
  const branchName = integrationBranchName(input.taskId);

  const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], {
    cwd: input.repoRoot,
  });
  if (exists.code === 0) {
    return { ok: true, branchName, created: false, code: null, reason: null };
  }

  const created = await git(["branch", branchName, "HEAD"], { cwd: input.repoRoot });
  if (created.code !== 0) {
    return {
      ok: false,
      branchName,
      created: false,
      code: "E_BRANCH_CREATE_FAILED",
      reason: created.stderr.trim() || "git branch 失败",
    };
  }
  return { ok: true, branchName, created: true, code: null, reason: null };
}

export interface IntegrationWorktreeResult {
  ok: boolean;
  branchName: string;
  cwd: string | null;
  code: string | null;
  reason: string | null;
}

/**
 * 拿到（必要时新建）integration 分支的工作树。
 *
 * 复用而不是重建：一个任务的多轮合流必须都落在同一棵树上，否则第二个 worker
 * 会得到一棵空树。分支已被别的树占用时 git 会直接报错 —— 那说明 integration 分支
 * 正被另一处使用，宁可失败也不并发写。
 */
export async function ensureIntegrationWorktree(input: {
  repoRoot: string;
  taskId: string;
  root?: string;
  git?: GitLike;
}): Promise<IntegrationWorktreeResult> {
  const git = input.git ?? createGitRunner;
  const root = input.root ?? defaultIntegrationRoot();
  const branch = await ensureIntegrationBranch({ repoRoot: input.repoRoot, taskId: input.taskId, git });
  if (!branch.ok) {
    return { ok: false, branchName: branch.branchName, cwd: null, code: branch.code, reason: branch.reason };
  }

  const existing = await findWorktreeForBranch(git, input.repoRoot, branch.branchName);
  if (existing) {
    return { ok: true, branchName: branch.branchName, cwd: existing, code: null, reason: null };
  }
  const target = integrationWorktreePath(root, input.taskId);

  if (existsSync(target)) {
    // 目录在但没挂到目标分支：多半是上一轮留下的残骸，不猜、不删，报出来。
    return {
      ok: false,
      branchName: branch.branchName,
      cwd: null,
      code: "E_WORKTREE_STALE",
      reason: `${target} 已存在但没挂在 ${branch.branchName} 上，需要人工清理`,
    };
  }

  // 先 prune 一遍残骸：上一次 add 可能只建了管理员区、checkout 没成功，留下一条
  // "登记在册但工作目录不存在"的僵尸记录。此时再 add 同名分支，git 会去写那条僵尸
  // 记录下的 index.lock 并报 "No such file or directory" —— 全量并发跑才复现。
  await git(["worktree", "prune"], { cwd: input.repoRoot });

  // 先把目录建出来。Windows + 高并发下 `git worktree add` 会先建管理员区再 checkout，
  // 此时目标目录还不存在，报的是 "Unable to create .../.git/index.lock: No such file
  // or directory" —— 这句话跟"路径写错"毫无关联，极难查（precommit 全量跑时才复现）。
  // 预先 mkdir 让父链落地，消掉这个抖动。
  mkdirSync(target, { recursive: true });

  const added = await git(["worktree", "add", target, branch.branchName], { cwd: input.repoRoot });
  if (added.code !== 0) {
    // git 报错但树其实挂上了（只是 checkout 抖了一下）：回读确认，别报假失败害得
    // 整个任务被记一次失败。
    const recovered = await findWorktreeForBranch(git, input.repoRoot, branch.branchName);
    if (recovered) {
      return { ok: true, branchName: branch.branchName, cwd: recovered, code: null, reason: null };
    }
    return {
      ok: false,
      branchName: branch.branchName,
      cwd: null,
      code: "E_WORKTREE_ADD_FAILED",
      reason: added.stderr.trim() || "git worktree add 失败",
    };
  }
  // 回读 git 报的路径，而不是返回我们自己拼的 target：Windows 上 tmpdir() 可能给
  // 8.3 短名（LUOWEI~1），git 给长名，调用方拿两个字符串比会莫名其妙不相等。
  const created = await findWorktreeForBranch(git, input.repoRoot, branch.branchName);
  return { ok: true, branchName: branch.branchName, cwd: created ?? target, code: null, reason: null };
}

/** 在 `git worktree list` 里找挂着这个分支的树，返回 git 报的规范化路径。 */
async function findWorktreeForBranch(
  git: GitLike,
  repoRoot: string,
  branchName: string,
): Promise<string | null> {
  const list = await git(["worktree", "list", "--porcelain"], { cwd: repoRoot });
  if (list.code !== 0) return null;
  for (const block of list.stdout.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length).trim();
    const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).trim();
    if (path && ref === `refs/heads/${branchName}`) return path;
  }
  return null;
}

export interface MergeIntoIntegrationResult {
  ok: boolean;
  targetBranch: string;
  commit: string | null;
  code: string | null;
  reason: string | null;
}

/**
 * 把 worker 分支合进 integration 分支。
 *
 * 合流在 integration 工作树里做，主 checkout 的 HEAD 全程不动 —— 这条性质由
 * `integration-branch.test.ts` 用真 git 仓库钉住（合完检查主分支还没那个文件）。
 */
export async function mergeWorkerIntoIntegration(input: {
  repoRoot: string;
  taskId: string;
  workerBranch: string;
  root?: string;
  git?: GitLike;
  merge?: typeof mergeOrchestratorBranch;
}): Promise<MergeIntoIntegrationResult> {
  const worktree = await ensureIntegrationWorktree(input);
  if (!worktree.ok || !worktree.cwd) {
    return {
      ok: false,
      targetBranch: worktree.branchName,
      commit: null,
      code: worktree.code,
      reason: worktree.reason,
    };
  }

  const merge = input.merge ?? mergeOrchestratorBranch;
  try {
    const result = await merge(
      { repoRoot: worktree.cwd, branchName: input.workerBranch },
      input.git ? { git: input.git } : {},
    );
    return { ok: true, targetBranch: result.targetBranch, commit: result.commit, code: null, reason: null };
  } catch (error) {
    if (error instanceof MergeBackError) {
      return { ok: false, targetBranch: worktree.branchName, commit: null, code: error.code, reason: error.message };
    }
    return {
      ok: false,
      targetBranch: worktree.branchName,
      commit: null,
      code: "E_MERGE_FAILED",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
