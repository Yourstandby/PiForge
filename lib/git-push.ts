import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * 快捷提交 + 推送（+ 可选建 PR）。
 *
 * 边界写死在这里，UI 别自己拼 git 命令：
 * - 只动**当前分支**，从不 force（`--force-with-lease` 都不加：这是"快捷推送"，
 *   不是"重写历史"的入口）。
 * - 没有改动就不提交、不推送，直接回一句原因 —— 免得生成空提交。
 * - 建 PR 走 `gh pr create --fill`：用的是 gh 自己的登录与远端，PiForge 不存 GitHub token。
 */
const run = promisify(execFile);

export interface PushStep {
  name: "commit" | "push" | "pr";
  ok: boolean;
  detail?: string;
}

export interface CommitPushResult {
  ok: boolean;
  steps: PushStep[];
  branch?: string;
  prUrl?: string;
  reason?: string;
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run("git", ["-C", cwd, ...args], {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: e.stdout ?? "", stderr: e.stderr || e.message || "" };
  }
}

/** 有没有可提交的东西（含未跟踪文件）：`status --porcelain` 非空即算。 */
export async function hasChanges(cwd: string): Promise<boolean> {
  const status = await git(cwd, ["status", "--porcelain"]);
  return status.ok && status.stdout.trim().length > 0;
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = result.stdout.trim();
  return result.ok && branch.length > 0 ? branch : null;
}

export async function commitAndPush(input: {
  cwd: string;
  message: string;
  createPullRequest?: boolean;
}): Promise<CommitPushResult> {
  const message = input.message.trim();
  if (message.length === 0) return { ok: false, steps: [], reason: "提交信息不能为空" };

  const branch = await currentBranch(input.cwd);
  if (!branch) return { ok: false, steps: [], reason: "当前不在任何分支上（分离 HEAD？）" };

  if (!(await hasChanges(input.cwd))) {
    return { ok: false, steps: [], branch, reason: "没有可提交的改动" };
  }

  const steps: PushStep[] = [];

  const added = await git(input.cwd, ["add", "-A"]);
  if (!added.ok) return { ok: false, steps: [{ name: "commit", ok: false, detail: added.stderr }], branch, reason: "git add 失败" };

  const committed = await git(input.cwd, ["commit", "-m", message]);
  steps.push({ name: "commit", ok: committed.ok, ...(committed.ok ? {} : { detail: committed.stderr }) });
  if (!committed.ok) return { ok: false, steps, branch, reason: "提交失败" };

  // -u：分支第一次推送时把上游建起来，否则后面 ahead/behind 无从算起。
  const pushed = await git(input.cwd, ["push", "-u", "origin", branch]);
  steps.push({ name: "push", ok: pushed.ok, ...(pushed.ok ? {} : { detail: pushed.stderr }) });
  if (!pushed.ok) return { ok: false, steps, branch, reason: "推送失败" };

  if (!input.createPullRequest) return { ok: true, steps, branch };

  try {
    const { stdout } = await run("gh", ["pr", "create", "--fill", "--head", branch], {
      cwd: input.cwd,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const url = /https:\/\/\S+/u.exec(stdout)?.[0];
    steps.push({ name: "pr", ok: true, ...(url ? { detail: url } : {}) });
    return { ok: true, steps, branch, ...(url ? { prUrl: url } : {}) };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || "").trim();
    steps.push({ name: "pr", ok: false, detail });
    // 推送已经成功，PR 失败只算这一步失败：别把已经发生的事说成没发生。
    return { ok: false, steps, branch, reason: /gh: (command )?not found|not recognized/iu.test(detail) ? "gh 命令不可用，PR 未创建（分支已推送）" : "建 PR 失败（分支已推送）" };
  }
}
