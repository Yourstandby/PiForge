/**
 * 远程任务的隔离工作区：git worktree。
 *
 * 为什么必须是 worktree 而不是「随便一个目录」：
 *   远端任务要改代码、还要把改动回传成 diff。用 worktree 才能拿到「相对 HEAD 的差异」，
 *   而且不会碰本机用户正在改的那份工作区（Q9 的硬约束）。
 *
 * 找不到仓库时退回普通空目录（任务照样能跑，只是没有 diff），绝不阻断。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { FabricWorkspace } from "./fabric-runner.ts";

const execFileAsync = promisify(execFile);

export interface GitWorktreeProviderOptions {
  /** git 可执行文件（测试里可注入）。 */
  git?: string;
  /** 起点提交，默认 HEAD。 */
  baseRef?: string;
  /** git 操作超时，毫秒。 */
  timeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * 会被父进程（git hook / IDE / Host 由钩子拉起时）注入的变量：
 * 一旦继承，子进程的 git 会指向**另一个仓库**，实测后果是 worktree add 报
 * "Unable to create .../index.lock: No such file or directory"（verify 的 pre-commit 钩子里必现）。
 * 所以这里显式清掉，让 git 只按 -C 给的目标仓库工作。
 */
const GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_WORK_TREE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
] as const;

export function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_KEYS) delete env[key];
  return env;
}

async function git(gitBin: string, args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(gitBin, args, {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: cleanGitEnv(),
  });
  return String(stdout);
}


/**
 * 仓库远端 URL 的识别与本地缓存克隆。
 *
 * 为什么需要它：跨机派活时 A 把自己本机的仓库路径当 hint 带过去，B 上根本没有那个路径
 * （同构路径假设只在两台机器目录结构完全一样时成立）。改成「传远端 URL，B 按 URL 找
 * 本地缓存克隆，没有就克隆一份」，这条路在任何两台机器上都成立。
 */
const GIT_URL_RE = /^(?:https?:\/\/|git@|ssh:\/\/|git:\/\/)/i;

export function isGitUrl(value: string): boolean {
  return GIT_URL_RE.test(value.trim());
}

/** 缓存目录：<agentDir>/fabric/repos/<url 哈希>，与产物库同级，跨版本不丢。 */
export function repoCachePath(agentDir: string, url: string): string {
  const hash = createHash("sha1").update(url.trim()).digest("hex").slice(0, 16);
  return join(agentDir, "fabric", "repos", hash);
}

/**
 * 把「本机 cwd」翻译成对端能理解的仓库标识：
 * 有 origin 就用远端 URL（最通用），没有就退回本地路径（同机/同构路径仍可用）。
 */
export async function describeWorkspace(
  cwd: string,
  options: GitWorktreeProviderOptions = {},
): Promise<string> {
  if (!cwd) return "";
  const gitBin = options.git ?? "git";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const root = await resolveRepoRoot(cwd, options);
  if (!root) return cwd;
  try {
    const url = (
      await git(gitBin, ["-C", root, "remote", "get-url", "origin"], timeoutMs)
    ).trim();
    return url || root;
  } catch {
    return root;
  }
}

/** 有缓存就用缓存；否则浅克隆一份（--bare 只为出 worktree，不要工作区）。 */
export async function ensureRepoForUrl(
  agentDir: string,
  url: string,
  options: GitWorktreeProviderOptions = {},
): Promise<string | null> {
  const gitBin = options.git ?? "git";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const cacheDir = repoCachePath(agentDir, url);
  if (existsSync(join(cacheDir, "HEAD"))) return cacheDir;
  mkdirSync(dirname(cacheDir), { recursive: true });
  try {
    await git(
      gitBin,
      ["clone", "--bare", "--filter=blob:none", url, cacheDir],
      timeoutMs,
    );
    return cacheDir;
  } catch (error) {
    options.log?.(
      `fabric repo clone failed for ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/** 从 hint（仓库路径 / 子目录）解析出仓库根；不是 git 仓库返回 null。 */
export async function resolveRepoRoot(
  hint: string,
  options: GitWorktreeProviderOptions = {},
): Promise<string | null> {
  const gitBin = options.git ?? "git";
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!hint) return null;
  try {
    const root = (await git(gitBin, ["-C", hint, "rev-parse", "--show-toplevel"], timeoutMs)).trim();
    return root || null;
  } catch {
    return null;
  }
}

/**
 * 每台机器的工作区准备器。
 *
 * 清理是硬要求：worktree 不删会一直占着分支与磁盘（一次远程任务一个分支）。
 */
export function createGitWorktreeProvider(
  agentDir: string,
  options: GitWorktreeProviderOptions = {},
) {
  const gitBin = options.git ?? "git";
  const baseRef = options.baseRef ?? "HEAD";
  const timeoutMs = options.timeoutMs ?? 60_000;

  // 先规范化到真实长路径：Windows 上 8.3 短路径（LUOWEI~1）与长路径混用时，
  // git 会找不到刚建好的 .git 目录（实测 "Unable to create .../index.lock"）。
  const baseDir = (() => {
    const dir = resolve(agentDir, "fabric", "worktrees");
    mkdirSync(dir, { recursive: true });
    try {
      return realpathSync.native(dir);
    } catch {
      return dir;
    }
  })();

  return async (input: { taskId: string; hint: string }): Promise<FabricWorkspace> => {
    const cwd = join(baseDir, input.taskId);
    // hint 可能是本机路径，也可能是仓库远端 URL（跨机的正常情况）。
    const local = await resolveRepoRoot(input.hint, options);
    const repo = local ?? (isGitUrl(input.hint) ? await ensureRepoForUrl(agentDir, input.hint, options) : null);
    if (!repo) {
      mkdirSync(cwd, { recursive: true });
      options.log?.(`fabric worktree: ${input.hint || "(no hint)"} 不是 git 仓库，退回普通目录`);
      return { cwd };
    }
    rmSync(cwd, { recursive: true, force: true });
    // 不预先创建目录：交给 git 自己建（预建空目录在短路径下会踩上面的坑）。
    // --detach：不建分支。分支模式下 git 需要先写 worktree 私有 admin 区的 index，
    // 在 Windows + 并行测试时偶发 "Unable to create .git/index.lock"（实测 ctor 未就绪）；
    // detached worktree 完全跳过这一步，且关掉分支就不用管清理时删分支。
    const addWorktree = () =>
      git(gitBin, ["-C", repo, "worktree", "add", "--detach", cwd, baseRef], timeoutMs);
    try {
      await addWorktree();
    } catch (error) {
      /**
       * Windows 上偶尔会留下「admin 里登记了、目录没建全」的半成品（实测报
       * index.lock 不存在）。先 prune 清掉死登记再重试一次，比直接失败合理：
       * 这个调用在远端任务的开头，失败就等于这次远程干活白派。
       */
      options.log?.(
        `fabric worktree add failed, pruning and retrying: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      rmSync(cwd, { recursive: true, force: true });
      await git(gitBin, ["-C", repo, "worktree", "prune"], timeoutMs).catch(() => "");
      await addWorktree();
    }
    return {
      cwd,
      /** 相对 HEAD 的完整差异（含未跟踪文件），二进制安全。 */
      diff: async () => {
        await git(gitBin, ["-C", cwd, "add", "-A"], timeoutMs);
        const text = await git(
          gitBin,
          ["-C", cwd, "diff", "--cached", "--binary", "--no-color", "--no-ext-diff", baseRef],
          timeoutMs,
        );
        return text ? Buffer.from(text, "utf8") : null;
      },
      cleanup: async () => {
        try {
          await git(gitBin, ["-C", repo, "worktree", "remove", "--force", cwd], timeoutMs);
        } catch (error) {
          options.log?.(
            `fabric worktree remove failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        // remove 失败也要把登记清掉，否则下次同 taskId 重跑会撞死登记。
        await git(gitBin, ["-C", repo, "worktree", "prune"], timeoutMs).catch(() => "");
        rmSync(cwd, { recursive: true, force: true });
      },
    };
  };
}
