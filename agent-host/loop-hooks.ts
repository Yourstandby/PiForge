/**
 * 阶段级 hook —— 让外部系统能在 loop 的关键时刻插一脚。
 *
 * 为什么放在事件流的边上而不是塞进 driver：hook 是**观测/通知**，它坏了不能
 * 把调度带坏。driver 只负责 emit，执行 hook 的是壳（extension），所以：
 *   - hook 失败只记一条事件，不改变 loop 的判定；
 *   - 默认非阻塞，要阻塞的人得显式写 `"blocking": true`（然后自己承担卡住的代价）。
 *
 * 命令通过 shell 执行，环境变量带上 PI_TASK_ID / PI_LOOP_OUTCOME / PI_HOOK_POINT，
 * 外部脚本不需要解析我们的 JSON 事件结构。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type HookPoint = "loop.start" | "loop.stop" | "task.dispatch" | "task.verified" | "task.blocked";

export interface HookCommand {
  command: string;
  blocking?: boolean;
  timeoutMs?: number;
}

/** 命令可以写成字符串简写（最常见），也可以写成对象带 blocking/timeoutMs。 */
export type HookConfig = Partial<Record<HookPoint, Array<HookCommand | string>>>;

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

export function hooksPath(cwd: string): string {
  return join(cwd, ".pi", "hooks.json");
}

export function loadHooks(cwd: string): HookConfig {
  const file = hooksPath(cwd);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const config: HookConfig = {};
    for (const point of ["loop.start", "loop.stop", "task.dispatch", "task.verified", "task.blocked"] as const) {
      const value = raw[point];
      if (!Array.isArray(value)) continue;
      const commands: HookCommand[] = [];
      for (const item of value) {
        if (typeof item === "string") {
          if (item.trim()) commands.push({ command: item.trim() });
          continue;
        }
        const record = (item ?? {}) as { command?: unknown; blocking?: unknown; timeoutMs?: unknown };
        const command = String(record.command ?? "").trim();
        if (!command) continue;
        commands.push({
          command,
          ...(record.blocking === true ? { blocking: true } : {}),
          ...(typeof record.timeoutMs === "number" && Number.isFinite(record.timeoutMs)
            ? { timeoutMs: Math.max(1000, Math.trunc(record.timeoutMs)) }
            : {}),
        });
      }
      if (commands.length > 0) config[point] = commands;
    }
    return config;
  } catch {
    // 配置坏了就当没配 hook：一个观测面的语法错误不该让整轮 loop 停摆。
    return {};
  }
}

/** 事件 → hook 点。纯函数，方便单测把映射钉死。 */
export function hookPointForEvent(event: { type: string; ok?: boolean }): HookPoint | null {
  switch (event.type) {
    case "dispatch":
      return "task.dispatch";
    case "verify":
      return event.ok ? "task.verified" : "task.blocked";
    case "artifact-missing":
    case "review":
      return null;
    case "stop":
      return "loop.stop";
    default:
      return null;
  }
}

export interface HookRunResult {
  point: HookPoint;
  command: string;
  ok: boolean;
  code: number | null;
  output: string;
}

export type HookRunner = (
  command: string,
  cwd: string,
  timeoutMs: number,
  env: Record<string, string>,
) => Promise<{ ok: boolean; code: number | null; output: string }>;

/** 默认执行器：shell 执行，只留输出尾部（hook 的用途是通知，不是报告全文）。 */
export const defaultHookRunner: HookRunner = (command, cwd, timeoutMs, env) =>
  new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, output: String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, output });
    });
  });

/**
 * 执行某个 hook 点的全部命令。
 *
 * 阻塞与非阻塞的差别只在**调用方等不等**：这里一律按顺序跑完返回结果，
 * 调用方拿 blocking 字段决定要不要 await。这样单测不需要并发也能覆盖。
 */
export async function runHooks(
  cwd: string,
  point: HookPoint,
  options: { config?: HookConfig; runner?: HookRunner; env?: Record<string, string> } = {},
): Promise<HookRunResult[]> {
  const config = options.config ?? loadHooks(cwd);
  const commands = config[point] ?? [];
  if (commands.length === 0) return [];
  const runner = options.runner ?? defaultHookRunner;
  const results: HookRunResult[] = [];
  for (const item of commands) {
    // 手写配置里经常直接写字符串；loadHooks 会规范化，但调用方也可能直接传 config。
    const command = typeof item === "string" ? item.trim() : String(item?.command ?? "").trim();
    if (!command) continue;
    const timeoutMs = (typeof item === "object" ? item.timeoutMs : undefined) ?? DEFAULT_HOOK_TIMEOUT_MS;
    const outcome = await runner(command, cwd, timeoutMs, options.env ?? {});
    results.push({ point, command, ...outcome });
  }
  return results;
}
