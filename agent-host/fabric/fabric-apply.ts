/**
 * 把远端任务的 diff 应用到本机仓库。
 *
 * 为什么不走 orchestrator_merge_back：那套是「同一台机器上的 worktree 合回本地分支」，
 * 跨机场景下远端根本没有本地分支可合，唯一可靠的载体就是 patch。所以这里用
 * git apply --3way，并且**先 --check 再真正应用**：宁可报冲突，也不留半套改动。
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { cleanGitEnv, resolveRepoRoot } from "./fabric-worktree.ts";

const execFileAsync = promisify(execFile);

export interface ApplyPatchOptions {
  repo: string;
  patch: Buffer;
  /** 只检查能不能干净应用，不写任何文件。默认 true（面板上要二次确认才真应用）。 */
  dryRun?: boolean;
  git?: string;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export type ApplyPatchResult =
  | { ok: true; dryRun: boolean; repo: string; message: string }
  | { ok: false; code: string; message: string };

async function gitApply(
  gitBin: string,
  repo: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await execFileAsync(gitBin, ["-C", repo, "apply", ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: cleanGitEnv(),
    });
    return { ok: true };
  } catch (error) {
    const stderr =
      typeof error === "object" && error && "stderr" in error
        ? String((error as { stderr?: unknown }).stderr ?? "")
        : "";
    return { ok: false, message: (stderr || (error instanceof Error ? error.message : String(error))).trim() };
  }
}

export async function applyPatchToRepo(options: ApplyPatchOptions): Promise<ApplyPatchResult> {
  const gitBin = options.git ?? "git";
  const timeoutMs = options.timeoutMs ?? 60_000;
  const dryRun = options.dryRun ?? true;
  if (options.patch.length === 0) {
    return { ok: false, code: "E_PATCH_EMPTY", message: "这个任务没有改动可应用" };
  }
  const repo = await resolveRepoRoot(options.repo, { git: gitBin });
  if (!repo) {
    return { ok: false, code: "E_NOT_A_REPO", message: `${options.repo} 不是 git 仓库` };
  }
  const work = mkdtempSync(join(tmpdir(), "pi-fabric-apply-"));
  const patchFile = join(work, "change.patch");
  try {
    writeFileSync(patchFile, options.patch);
    const args = ["--3way", "--whitespace=nowarn", patchFile];
    // 先检查：git apply 失败可能已经改了一半文件，--check 通过才是真的能干净落地。
    const check = await gitApply(gitBin, repo, ["--check", ...args], timeoutMs);
    if (check.ok === false) {
      options.log?.(`fabric apply check failed for ${repo}`);
      return {
        ok: false,
        code: "E_APPLY_CONFLICT",
        message: `补丁无法干净应用（本地可能已改过同一批文件）：${check.message.slice(0, 500)}`,
      };
    }
    if (dryRun) {
      return { ok: true, dryRun: true, repo, message: "可以干净应用" };
    }
    const applied = await gitApply(gitBin, repo, args, timeoutMs);
    if (applied.ok === false) {
      return {
        ok: false,
        code: "E_APPLY_FAILED",
        message: `应用补丁失败：${applied.message.slice(0, 500)}`,
      };
    }
    return { ok: true, dryRun: false, repo, message: "已应用到本地仓库，改动未提交" };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
