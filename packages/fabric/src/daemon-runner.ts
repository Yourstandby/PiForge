/**
 * 阶段 c 的远程执行器：把 Fabric 远程任务接到「用户配置的一条 shell 命令行」上。
 *
 * 为什么不复用 fabric-runner.ts 的 spawnSubagent：
 *   那条路要求整个 Pi SDK / 会话 / 模型配置在场。--fabric-only daemon 是从 Electron 里
 *   剥出来的裸进程，它只需要「给一段 prompt，跑一个 agent CLI，收 diff」。
 *   执行器由用户填（--exec "pi -p {prompt}" / "claude -p {prompt}"），本文件不认识任何具体 agent。
 *
 * 两条硬约束与 spawnSubagent 一致：
 *   1. 工作目录必须来自 prepareWorkspace（独立 git worktree），绝不直接用本机用户工作区；
 *   2. 有 repo 才回传 patch；没有 repo 的任务只回文字结论。
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { progressNote } from "../../../contract/domains/fabric.ts";
import type { FabricRemoteRunner } from "./dispatcher.ts";

export interface ShellRunnerOptions {
  /** 例如 `pi -p {prompt}`；没有 {prompt} 占位符时把它拼在末尾。 */
  exec: string;
  /** 被派方默认仓库：远程任务在它的 worktree 副本里跑，改动用 patch 回传。 */
  repo?: string | null;
  agentDir: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** 每条远程任务落一行审计（jsonl）；不给就不记。 */
  auditPath?: string | null;
  log?: (message: string) => void;
}

export const DEFAULT_TASK_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** 把 prompt 变成「能安全塞进一条命令行」的一个参数。 */
export function quotePrompt(text: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `"${text.replace(/"/g, '\\"')}"`;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export function buildCommand(
  template: string,
  prompt: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const quoted = quotePrompt(prompt, platform);
  return template.includes("{prompt}") ? template.split("{prompt}").join(quoted) : `${template} ${quoted}`;
}

interface ShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runShell(command: string, cwd: string, timeoutMs: number, maxBytes: number): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, FABRIC_WORKDIR: cwd },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (current: string, chunk: Buffer) =>
      current.length >= maxBytes ? current : current + chunk.toString("utf8").slice(0, maxBytes - current.length);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = cap(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = cap(stderr, chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // 必须杀进程树：agent CLI 常有自己的子进程，只杀父进程会留下孤儿继续写文件。
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
    }, Math.max(1_000, timeoutMs));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function git(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
  };
}

export interface PreparedWorkspace {
  cwd: string;
  diff?: () => Promise<Buffer | null>;
  cleanup?: () => Promise<void>;
}

/** 有 repo 就开一间 worktree（detached HEAD），没有就退到 agentDir 下的 scratch 目录。 */
export function prepareWorkspace(options: ShellRunnerOptions, taskId: string): PreparedWorkspace {
  const repo = options.repo?.trim();
  if (!repo) {
    const cwd = path.join(options.agentDir, "fabric", "scratch", taskId);
    mkdirSync(cwd, { recursive: true });
    return {
      cwd,
      cleanup: async () => {
        rmSync(cwd, { recursive: true, force: true });
      },
    };
  }
  const cwd = path.join(options.agentDir, "fabric", "worktrees", taskId);
  mkdirSync(path.dirname(cwd), { recursive: true });
  const added = git(["worktree", "add", "--detach", cwd, "HEAD"], repo);
  if (!added.ok) {
    throw new Error(`E_WORKSPACE: git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
  }
  return {
    cwd,
    diff: async () => {
      // 先 add -A 让新建文件进 patch；--binary 保证二进制也能原样回传。
      git(["add", "-A"], cwd);
      const result = git(["diff", "--cached", "--binary", "--no-color"], cwd);
      if (!result.ok) {
        options.log?.(`fabric diff failed: ${result.stderr.trim()}`);
        return null;
      }
      return result.stdout.trim() ? Buffer.from(result.stdout, "utf8") : null;
    },
    cleanup: async () => {
      git(["worktree", "remove", "--force", cwd], repo);
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

function audit(options: ShellRunnerOptions, record: Record<string, unknown>): void {
  if (!options.auditPath) return;
  try {
    mkdirSync(path.dirname(options.auditPath), { recursive: true });
    appendFileSync(options.auditPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch (error) {
    options.log?.(`fabric audit append failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function createShellRunner(options: ShellRunnerOptions): FabricRemoteRunner {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return {
    async run(input) {
      const startedAt = Date.now();
      const workspace = prepareWorkspace(options, input.taskId);
      input.onProgress(progressNote("workspace_ready", undefined, `已在 ${workspace.cwd} 就绪`));
      const prompt = [
        input.prompt,
        "",
        "---",
        "远程派活说明：上面的任务来自另一台已配对机器，请在当前工作目录内完成；",
        "结束时用不超过 8 行说明：做了什么、改了哪些文件、有没有风险。",
      ].join("\n");
      const command = buildCommand(options.exec, prompt);
      options.log?.(`fabric task ${input.taskId} start in ${workspace.cwd}`);
      let result: ShellResult;
      try {
        result = await runShell(command, workspace.cwd, timeoutMs, maxBytes);
        const diff = workspace.diff ? await workspace.diff().catch(() => null) : null;
        audit(options, {
          at: new Date(startedAt).toISOString(),
          taskId: input.taskId,
          grant: input.grant,
          command: options.exec,
          cwd: workspace.cwd,
          exitCode: result.code,
          timedOut: result.timedOut,
          ms: Date.now() - startedAt,
          diffBytes: diff?.length ?? 0,
          stdout: result.stdout.slice(-4_000),
          stderr: result.stderr.slice(-2_000),
        });
        if (result.timedOut) throw new Error(`E_TIMEOUT: 超过 ${timeoutMs} ms 未结束，已杀掉进程树`);
        return {
          summary: (result.stdout || result.stderr || "(无输出)").replace(/\r\n/g, "\n").trim().slice(0, 1_200),
          files: [],
          exitCode: result.code ?? 0,
          result: Buffer.from(`${result.stdout}\n${result.stderr}`.trim(), "utf8"),
          diff,
        };
      } catch (error) {
        audit(options, {
          at: new Date(startedAt).toISOString(),
          taskId: input.taskId,
          grant: input.grant,
          command: options.exec,
          cwd: workspace.cwd,
          error: error instanceof Error ? error.message : String(error),
          ms: Date.now() - startedAt,
        });
        throw error;
      } finally {
        await workspace.cleanup?.().catch(() => undefined);
      }
    },
  };
}
