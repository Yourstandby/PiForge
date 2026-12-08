/**
 * 子 Agent 的工作区隔离。
 *
 * 破过的坑：子 Agent 默认继承 bash/write/edit（见 tool-grants.ts），但一直跑在
 * **父仓库根目录**上 —— 派 2–4 个并行子 agent 改同一棵树，等于让它们互相覆盖，
 * 汇总时只能靠人肉分辨谁的改动还在。这不是「子 agent 不能干活」，是「没给它们
 * 各自的桌面」。
 *
 * 做法与 orchestrator worker 同源（lib/git-worktree.ts）：
 *   1. 每个子 agent 一个独立 worktree + 独立分支，挂在 ~/.pi/orchestrator-worktrees 下；
 *   2. 登记授权根 + node_modules 软链（不链的话 worktree 里跑测试必失败）；
 *   3. 收尾时把改动收成一份 unified diff 再从磁盘回收工作树 —— 父 agent 拿补丁
 *      自己 git apply。子 agent 之间永远不会互相踩。
 *
 * 非 git 目录 / 显式 isolate="shared" 时退回父 cwd，并在报告里说明：那时并行写
 * 文件就是覆盖，责任在调用方。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { addAllowedRoot } from "./allowed-roots.ts";
import { createGitWorktree, removeGitWorktree, type GitWorktreeResult } from "../lib/git-worktree.ts";

const run = promisify(execFile);

/** 回传给父 agent 的补丁上限：再大就不该走工具结果，而是让它自己去看分支。 */
const MAX_PATCH_CHARS = 8_000;
/**
 * 子 Agent 工作树的根目录（默认 `~/.pi/orchestrator-worktrees`）。
 *
 * 为什么可覆盖：测试与并行进程会共用同一个根目录，一方回收/删除时另一方正在
 * `git add -A`，「互踩」会表现成神必的 `index.lock: No such file or directory`。
 * 让调用方（测试、隔离实例）能指到自己的临时目录，比在测试里加 sleep 靠谱。
 */
export const SUBAGENT_WORKTREE_ROOT_ENV = "PIFORGE_SUBAGENT_WORKTREE_ROOT";

export function resolveWorktreeRoot(env: Record<string, string | undefined> = process.env): string {
  const raw = env[SUBAGENT_WORKTREE_ROOT_ENV]?.trim();
  if (raw && isAbsolute(raw)) return raw;
  return join(homedir(), ".pi", "orchestrator-worktrees");
}

export type ChildIsolation = "worktree" | "shared";

export interface ChildWorkspace {
  /** 子 Agent 真正的工作目录（worktree 或父 cwd）。 */
  cwd: string;
  /** 父仓库目录：回收「复用的工作树」时要在它里面跑 `git worktree remove`。 */
  sourceCwd: string;
  /** null = 没隔离。 */
  worktree: GitWorktreeResult | null;
  /** 复用的既有 worktree 路径（续派场景）。有值时不需要 apply 任何补丁。 */
  reusedFrom?: string;
  /** 写进报告的一行说明（隔离成功 / 为什么退回）。 */
  note: string;
}

/**
 * 复用上一轮留下的 worktree（续派用）。
 *
 * 为什么值得做：每次 spawn 新建工作树 + 把上一轮的 diff 手工 apply 是两笔固定税，
 * 而 apply 冲突是真实事故源（主 Agent 在父树里已有同名改动时必炸）。
 * 续派直接落在同一棵树上，改动本来就还在。
 */
async function adoptWorktree(
  reusePath: string,
): Promise<{ ok: true; cwd: string; branch: string } | { ok: false; reason: string }> {
  if (!existsSync(reusePath)) return { ok: false, reason: "路径不存在（可能已被回收）" };
  if (!existsSync(join(reusePath, ".git"))) return { ok: false, reason: "不是 git worktree（缺 .git）" };
  try {
    const top = (await git(reusePath, ["rev-parse", "--show-toplevel"])).trim();
    if (!top) return { ok: false, reason: "rev-parse 没返回顶层目录" };
    const branch = (await git(reusePath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    return { ok: true, cwd: reusePath, branch: branch || "(detached)" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: message.slice(0, 120) };
  }
}

function worktreeTarget(id: string): string {
  return join(resolveWorktreeRoot(), "subagent-" + id.replace(/^subagent-/, "").slice(0, 12));
}

/**
 * 零拷贝把主仓库依赖链进 worktree。
 *
 * 不链 = worktree 里跑 npm test / pre-commit 钩子必然缺依赖，子 agent 会误判
 * 「我的改动把项目改坏了」。npm ci 要几分钟且每个 worktree 一份，软链是唯一
 * 现实的选择（已知副作用：worktree 里 npm install 会写进主仓库的 node_modules）。
 */
function linkNodeModules(worktreeCwd: string, repoRoot: string): void {
  const source = join(repoRoot, "node_modules");
  const target = join(worktreeCwd, "node_modules");
  if (!existsSync(source) || existsSync(target)) return;
  try {
    symlinkSync(source, target, "junction");
  } catch {
    // 链不上不致命：子 agent 只是跑不了依赖测试，报告里会体现为 UNVERIFIED。
  }
}

/** 打开子 Agent 的工作区。失败不抛：退回共享目录并说明原因。 */
export async function openChildWorkspace(input: {
  cwd: string;
  id: string;
  isolate: ChildIsolation;
  /** 续派：复用上一轮 `keepWorktree` 留下的工作树（路径来自上一轮回包）。 */
  reusePath?: string;
}): Promise<ChildWorkspace> {
  if (input.reusePath) {
    const adopted = await adoptWorktree(input.reusePath);
    if (adopted.ok) {
      addAllowedRoot(adopted.cwd);
      return {
        cwd: adopted.cwd,
        sourceCwd: input.cwd,
        worktree: null,
        reusedFrom: adopted.cwd,
        note:
          "Isolation: reused git worktree (" +
          adopted.branch +
          ") at " +
          adopted.cwd +
          " — 上一轮的改动还在里面，不需要 apply 任何补丁。",
      };
    }
    // 复用失败不静默：照常开一个新的工作区，并把原因写在 note 里。
    const fallback = await openFreshWorkspace(input);
    fallback.note += "（reuseWorktree 复用失败：" + adopted.reason + "，已重新隔离一个工作树）";
    return fallback;
  }
  return openFreshWorkspace(input);
}

async function openFreshWorkspace(input: {
  cwd: string;
  id: string;
  isolate: ChildIsolation;
}): Promise<ChildWorkspace> {
  if (input.isolate === "shared") {
    return {
      cwd: input.cwd,
      sourceCwd: input.cwd,
      worktree: null,
      note:
        "Isolation: shared working tree (parent cwd). Concurrent writes from sibling sub-agents can overwrite each other.",
    };
  }
  try {
    const worktreeRoot = resolveWorktreeRoot();
    mkdirSync(worktreeRoot, { recursive: true });
    addAllowedRoot(worktreeRoot);
    const worktree = await createGitWorktree({ sourceCwd: input.cwd, targetCwd: worktreeTarget(input.id) });
    addAllowedRoot(worktree.cwd);
    linkNodeModules(worktree.cwd, worktree.repoRoot);
    return {
      cwd: worktree.cwd,
      sourceCwd: input.cwd,
      worktree,
      note:
        "Isolation: private git worktree (" +
        worktree.branchName +
        ") — your edits cannot collide with sibling sub-agents. The parent receives your changes as a diff.",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      cwd: input.cwd,
      sourceCwd: input.cwd,
      worktree: null,
      note:
        "Isolation: unavailable (" +
        message.slice(0, 160) +
        ") — working directly in the parent tree, so concurrent writes from siblings can overwrite this one.",
    };
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

async function changedFiles(cwd: string): Promise<string[]> {
  const out = await git(cwd, ["status", "--porcelain"]);
  return out
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
}

/**
 * 收尾：把改动收成 unified diff（含新文件），再从磁盘回收 worktree。
 *
 * 顺序不能反 —— 先删工作树就再也拿不到改动了。取 patch 前 git add -A 是为了让
 * 新建文件也进 diff（否则父 agent 拿到一份「少了新文件」的补丁）。
 */
export async function closeChildWorkspace(
  workspace: ChildWorkspace,
  options: { keep?: boolean } = {},
): Promise<string> {
  const worktree = workspace.worktree;
  const target = worktree?.cwd ?? workspace.reusedFrom ?? null;
  if (!target) return "";
  const branch = worktree?.branchName ?? "(reused)";
  let patch = "";
  try {
    const files = await changedFiles(target);
    if (files.length > 0) {
      /**
       * 先 add 再取 --cached：新文件也才能进 diff。但 add 可能因为索引锁/文件句柄
       * （Windows 上并发扫描、杀软、另一个进程刚回收过这棵树）失败一次 ——
       * 这时候**不能把整份补丁丢掉**：退回未暂存 diff，文件清单已经在上面的 header 里。
       */
      let diff = "";
      let staged = true;
      try {
        await git(target, ["add", "-A"]);
      } catch {
        staged = false;
      }
      try {
        diff = await git(target, ["diff", staged ? "--cached" : "--no-color", ...(staged ? [] : ["--unified=3"])]);
      } catch {
        diff = "";
      }
      const header =
        "Files changed (" +
        files.length +
        "): " +
        files.slice(0, 20).join(", ") +
        (files.length > 20 ? ", …" : "");
      const body =
        diff.length > MAX_PATCH_CHARS
          ? diff.slice(0, MAX_PATCH_CHARS) +
            "\n… (diff truncated at " +
            MAX_PATCH_CHARS +
            " chars; branch " +
            branch +
            " still exists)"
          : diff;
      patch = header + "\n\n" + body.trim();
    }
  } catch (error) {
    patch = "Patch collection failed: " + (error instanceof Error ? error.message : String(error));
  }
  /**
   * keep = 续派场景：diff 照收（主 Agent 要能看到干了什么），但目录留着，
   * 下一轮 spawn 直接 `reuseWorktree: "<target>"` 接着改，省一次 checkout 和一次
   * 可能冲突的 apply。回包里必须带路径，否则主 Agent 不知道这棵树上还有活。
   */
  if (options.keep) {
    return (
      (patch ? patch + "\n\n" : "") +
      '[worktree kept at ' + target + ' — 续派用 reuseWorktree:"' + target + '" 接着改，不要 apply 上面的补丁]'
    );
  }
  try {
    if (worktree) {
      await removeGitWorktree(worktree, undefined, { removeBranch: false });
    } else {
      // 复用的工作树没有 GitWorktreeResult：在父仓库里直接摘掉它。
      await git(workspace.sourceCwd, ["worktree", "remove", "--force", target]);
    }
  } catch {
    // 回收失败不致命：目录留在 ~/.pi/orchestrator-worktrees 下，可人工清理。
  }
  return patch;
}
