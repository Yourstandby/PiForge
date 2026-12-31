/**
 * 工具调用护栏（P0）：给 shell 类工具补**默认超时 + 上限封顶**，并在单批并行过多时给一次低成本提醒。
 *
 * 为什么需要：
 *   1. pi 的 bash/powershell 的 `timeout` 是「可选、无默认值」——模型不传就永不超时。
 *      实测过 25 个调用并行、其中一个长驻调用（拉起 Host / measure 脚本）把整批挂到 300s 才出错。
 *   2. 超时是 pi 原生能力（超时后 `killProcessTree`），这里只改 `event.input.timeout`，
 *      不新造进程管理层、不装 watchdog。
 *
 * 原则（不降质的边界）：
 *   - **只补参数，不改结果**：正常返回的正文一个字都不动；
 *   - **绝不阻塞调用**：并行过多时只在结果尾部追加一句提醒，不 block、不丢工作；
 *   - **错误永不改写**：仅当错误本身就是 `timeout:<秒>` 时追加一句「怎么改」，原有正文完整保留；
 *   - codemode 脚本内的嵌套调用（`parentToolCallId` 非空）正是鼓励的路径，不计入并行数。
 *
 * 开关：`PIFORGE_TOOL_GUARD=0` 整体关闭（A/B 实测用）。
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  InlineExtension,
} from "./sdk-adapter.ts";
import { readDesktopSettings, type ToolGuardSettings } from "../lib/desktop-settings.ts";
import { getActiveLoopTier, loopTierDirective, loopTierLimits } from "../lib/loop-tier.ts";
import { isDelegateEnabled, looksDelegated, writeToolPaths } from "./delegate-gate.ts";
import { guardWrite, noteDelegated, noteTouch } from "./delegate-wire.ts";

const SHELL_TOOL_NAMES: readonly string[] = ["bash", "powershell"];

/** 派活闸门按会话立项；拿不到会话 id 时用一个占位，不能因此装作"没碰过文件"。 */
function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager.getSessionId() || "unknown";
  } catch {
    return "unknown";
  }
}

export interface ToolGuardConfig {
  enabled: boolean;
  /** 普通命令默认超时（秒）。 */
  defaultSeconds: number;
  /** 普通命令上限（秒）。 */
  maxSeconds: number;
  /** 重型命令（编译 / 测试 / 打包 / 长驻脚本）默认与上限（秒）。 */
  heavySeconds: number;
  /** 单批并行调用数超过这个值时，追加一次提醒。 */
  maxParallel: number;
}

export const DEFAULT_TOOL_GUARD: ToolGuardConfig = {
  enabled: true,
  defaultSeconds: 45,
  maxSeconds: 300,
  heavySeconds: 300,
  maxParallel: 12,
};

/**
 * 重型命令：默认给更长的超时，否则真会误杀（`npm run dist` / 全量测试经常 >120s）。
 * 注意这是「给够时间」，不是「允许无限」——仍然有 heavySeconds 封顶。
 */
const HEAVY_PATTERNS: readonly RegExp[] = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|pack|dist|lint|smoke|dev)/i,
  /\b(?:npm|pnpm|yarn)\s+(?:ci|install|i)\b/i,
  /\bnode\s+(?:scripts|agent-host|electron)\//i,
  /\b(?:tsc|vitest|jest|electron-builder|playwright)\b/i,
  /\bgit\s+(?:clone|fetch|push|pull|gc|checkout)\b/i,
];

export function isHeavyCommand(command: string): boolean {
  return HEAVY_PATTERNS.some((pattern) => pattern.test(command));
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function resolveToolGuard(env: Record<string, string | undefined> = process.env): ToolGuardConfig {
  return {
    enabled: env.PIFORGE_TOOL_GUARD !== "0",
    defaultSeconds: positiveNumber(env.PIFORGE_TOOL_TIMEOUT_SECONDS, DEFAULT_TOOL_GUARD.defaultSeconds),
    maxSeconds: positiveNumber(env.PIFORGE_TOOL_TIMEOUT_MAX_SECONDS, DEFAULT_TOOL_GUARD.maxSeconds),
    heavySeconds: positiveNumber(env.PIFORGE_TOOL_TIMEOUT_HEAVY_SECONDS, DEFAULT_TOOL_GUARD.heavySeconds),
    maxParallel: positiveNumber(env.PIFORGE_TOOL_MAX_PARALLEL, DEFAULT_TOOL_GUARD.maxParallel),
  };
}

export type TimeoutAction = "kept" | "defaulted" | "clamped" | "repaired";

export interface TimeoutOutcome {
  seconds: number;
  action: TimeoutAction;
}

/**
 * 纯函数：就地改 `input.timeout`（pi 的 schema 字段，单位秒），返回实际生效值。
 * `input` 里没有 `command` 时按普通命令处理。
 */
export function guardShellTimeout(
  input: Record<string, unknown>,
  config: ToolGuardConfig = DEFAULT_TOOL_GUARD,
): TimeoutOutcome | null {
  const command = typeof input.command === "string" ? input.command : "";
  const heavy = isHeavyCommand(command);
  const cap = heavy
    ? Math.max(config.heavySeconds, config.maxSeconds)
    : Math.max(config.maxSeconds, config.defaultSeconds);
  const preferred = Math.min(
    heavy ? Math.max(config.heavySeconds, config.defaultSeconds) : config.defaultSeconds,
    cap,
  );

  const raw = input.timeout;
  if (raw === undefined || raw === null) {
    input.timeout = preferred;
    return { seconds: preferred, action: "defaulted" };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    // 模型偶尔传 "300" / NaN / 0：修成可用值，而不是让 pi 抛 "Invalid timeout"。
    input.timeout = preferred;
    return { seconds: preferred, action: "repaired" };
  }
  if (raw > cap) {
    input.timeout = cap;
    return { seconds: cap, action: "clamped" };
  }
  return { seconds: raw, action: "kept" };
}

/** 只在超时错误之后追加的一句改法（正文照旧在前面）。 */
export const TIMEOUT_HINT =
  "[tool-guard] 已到超时上限并终止进程树。改法：① 拆成小段、每段自带 timeout；② 长驻任务改用受管后台进程；③ 只要摘要时给脚本加 --summary，别整篇回放。";

export function isTimeoutError(text: string): boolean {
  return /\btimeout:\s*\d+/i.test(text);
}

export function isShellTool(toolName: string): boolean {
  return SHELL_TOOL_NAMES.includes(toolName);
}

/** 单批并行过多时的一次性提醒（每批最多一条，避免 25 条重复提示）。 */
export function parallelAdvisory(parallel: number, maxParallel: number): string {
  return (
    `[tool-guard] 本批并行 ${parallel} 个调用（建议 ≤${maxParallel}）。` +
    "超过这个数量后总耗时由最慢那条决定，且 Windows 下并发 fork 会互相抢管道。" +
    "后续请把独立读取合并进一次 codemode 脚本，重型命令单独跑。"
  );
}

/**
 * 每个用户轮的工具调用预算是**批次口径**：单批并行 ≤12，2–3 批是普通改动的正常量，
 * 所以硬顶放到 24（≈2 个满载批次），第 12 次（≈1 批满载）要求自检。
 * 只统计顶层调用（codemode 脚本内的嵌套调用不重复计），与并行计数口径一致。
 */
export const TURN_BUDGET = { softLimit: 12, hardLimit: 24 } as const;

/** loop 轮次（调用过 loop_run / iteration_start 之后）的预算：硬上限默认 120。 */
export const LOOP_TURN_BUDGET = { softLimit: 12, hardLimit: 120 } as const;

/** 进入 loop 轮次的两个工具：它们之后本会话的调用预算切到 loop 上限。 */
const LOOP_ENTRY_TOOL_NAMES: readonly string[] = ["loop_run", "iteration_start"];

/**
 * 每用户轮工具调用预算的生效值（env 可调，hardLimit=0 表示关掉预算提醒）：
 *   PIFORGE_TURN_BUDGET_SOFT / PIFORGE_TURN_BUDGET_HARD（默认 12 / 24）
 */
function validLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

export function resolveTurnBudget(
  env: Record<string, string | undefined> = process.env,
  settings?: ToolGuardSettings,
): { softLimit: number; hardLimit: number } {
  const read = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
  };
  const softLimit = read("PIFORGE_TURN_BUDGET_SOFT", TURN_BUDGET.softLimit);
  const hardLimit =
    validLimit(settings?.maxCallsPerRound) ?? read("PIFORGE_TURN_BUDGET_HARD", TURN_BUDGET.hardLimit);
  return { softLimit, hardLimit };
}

/** loop 轮次的预算：不发软提示，硬上限取 settings.toolGuard.loopMaxCallsPerRound（默认 120）。 */
export function resolveLoopTurnBudget(
  env: Record<string, string | undefined> = process.env,
  settings?: ToolGuardSettings,
): { softLimit: number; hardLimit: number } {
  const raw = env.PIFORGE_LOOP_TURN_BUDGET_HARD;
  const fromEnv = raw !== undefined && raw.trim() !== "" ? Number(raw) : Number.NaN;
  const envHard =
    Number.isFinite(fromEnv) && fromEnv >= 0 ? Math.trunc(fromEnv) : LOOP_TURN_BUDGET.hardLimit;
  const hardLimit = validLimit(settings?.loopMaxCallsPerRound) ?? envHard;
  // loop 轮次不发自检软提示：12 次就劝停会把 120 的额度白给掉。
  return { softLimit: 0, hardLimit };
}

export const TURN_SELF_CHECK_HINT =
  "[tool-guard] 本轮已用 12/24 次调用（约一个满载批次）—— 批后自检：现有输出是否已经够直接交付？" +
  "够就停手写结论，不要再补探针；不够就把剩余工作并成一批发完。";

export const TURN_BUDGET_EXHAUSTED_HINT =
  "[tool-guard] 本轮 24 次调用已用完（约两个满载批次）：停止新的探测，先交付可验证的结论与剩余待办，留给下一轮继续。";

/**
 * 复杂/持续跑档本轮 token 预算（`loopTierLimits("complex").tokenCap`）耗尽：
 * 宿主真的拦下后续顶层工具调用，而不只是提醒——提示词早已写「宿主会强制放宽预算 5,000,000」，
 * 但此前这个数只在 loop_run 内部生效，普通对话轮 213 次请求 / 25M tokens 一路放行（2026-12-30 实测）。
 */
export function turnTokenBudgetHint(used: number, cap: number): string {
  return `[tool-guard] 本轮 token 预算已用完（${used}/${cap} tokens，持续跑档上限）：停止调用工具，直接总结已完成的结论与剩余待办，留给下一轮继续。`;
}

/** codemode 的工具名（与 `desktop-codemode-observer-extension` 同一口径）。 */
const CODEMODE_TOOL_NAME = "codemode";

/**
 * codemode 的「单调用脚本」提醒（每用户轮最多一次）。
 *
 * 为什么需要：脚本化只在**一次编排 ≥2–3 个调用**时才省往返。实测（真实会话 12 个
 * 脚本 12 个单调用；`node scripts/measure-long-session.mjs --scenario rounds
 * --codemode only` 同样 12/12）模型默认写的就是 `await tools.bash(...)` 一条，于是
 * 每轮多付沙箱启动 + 代码块，轮次一个不少。这条只提醒一次、不改结果正文，与并行
 * 提醒同一机制。
 */
export const CODEMODE_SINGLE_CALL_HINT =
  "[tool-guard] 这个脚本只调了 1 个工具：codemode 的收益从 2–3 个调用起，单调用等于多付一层沙箱与代码块。" +
  "下一批把互相独立的读取/查询并进同一个脚本；真有串行依赖再拆轮。";

/**
 * 同一用户轮第二个起的单调用脚本直接拦下（不再只提醒）。
 * 串行依赖的单调用在脚本首行写 `// serial` 放行。
 */
export const CODEMODE_SINGLE_CALL_BLOCK_HINT =
  "[tool-guard] 本轮已有单调用脚本，再发会被拦下：把剩余互不依赖的调用全部并进一个 codemode 脚本重发" +
  "（Promise.allSettled([...])）。确属串行依赖的单调用，请在脚本首行写 // serial 再发。";

/** 数一个脚本里出现了几次 `tools.<name>(`（模型写的是纯 JS 源，只能文本数）。 */
export function countScriptToolCalls(code: string): number {
  return (code.match(/tools\.[A-Za-z_$][\w$]*\s*\(/g) ?? []).length;
}

/** 每用户轮计数：`use` 返回该次调用结束后应追加的提醒，`reset` 在新用户轮开始时调用。 */
export function createTurnBudgetTracker(
  softLimit: number = TURN_BUDGET.softLimit,
  hardLimit: number = TURN_BUDGET.hardLimit,
) {
  let used = 0;
  const isDefault = softLimit === TURN_BUDGET.softLimit && hardLimit === TURN_BUDGET.hardLimit;
  return {
    use(nested: boolean): string | undefined {
      if (nested || hardLimit <= 0) return undefined;
      used += 1;
      if (softLimit > 0 && used === softLimit) {
        return isDefault
          ? TURN_SELF_CHECK_HINT
          : `[tool-guard] 本轮已用 ${used}/${hardLimit} 次调用 —— 批后自检：现有输出是否已经够直接交付？`;
      }
      if (used >= hardLimit) {
        return isDefault
          ? TURN_BUDGET_EXHAUSTED_HINT
          : `[tool-guard] 本轮 ${hardLimit} 次调用已用完：停止新的探测，先交付可验证的结论与剩余待办。`;
      }
      return undefined;
    },
    reset(): void {
      used = 0;
    },
    get used(): number {
      return used;
    },
  };
}

export interface ToolGuardStats {
  defaulted: number;
  clamped: number;
  repaired: number;
  advisories: number;
  timeoutHints: number;
  peakParallel: number;
  turnSelfChecks: number;
  turnBudgetHits: number;
  /** 落到 codemode 亏损区（单调用脚本）的次数、实际发出的提醒次数、被硬拦的次数。 */
  singleCallScripts: number;
  singleCallHints: number;
  singleCallBlocks: number;
}

export function emptyToolGuardStats(): ToolGuardStats {
  return {
    defaulted: 0,
    clamped: 0,
    repaired: 0,
    advisories: 0,
    timeoutHints: 0,
    peakParallel: 0,
    turnSelfChecks: 0,
    turnBudgetHits: 0,
    singleCallScripts: 0,
    singleCallHints: 0,
    singleCallBlocks: 0,
  };
}

/**
 * 单批并行计数：`begin` 返回提醒文案（仅第一次超限时），`end` 在批次清空时复位。
 * 嵌套调用（codemode 脚本内）不计入。
 */
export function createParallelTracker(maxParallel: number) {
  const inFlight = new Set<string>();
  let advisorySent = false;
  let peak = 0;

  return {
    begin(toolCallId: string, nested: boolean): string | undefined {
      if (nested) return undefined;
      inFlight.add(toolCallId);
      if (inFlight.size > peak) peak = inFlight.size;
      if (inFlight.size > maxParallel && !advisorySent) {
        advisorySent = true;
        return parallelAdvisory(inFlight.size, maxParallel);
      }
      return undefined;
    },
    end(toolCallId: string): void {
      inFlight.delete(toolCallId);
      if (inFlight.size === 0) advisorySent = false;
    },
    get peakParallel(): number {
      return peak;
    },
    get size(): number {
      return inFlight.size;
    },
  };
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
    .join("");
}

export interface DesktopToolGuardOptions {
  /** 运行期开关（设置页可关）；与 env 开关取与。 */
  enabled?: () => boolean;
  env?: Record<string, string | undefined>;
  /** 读 desktop-settings.json 的 toolGuard 配置；每用户轮开始重读，改完下一条消息生效。 */
  agentDir?: string;
  /** loop 实验开关：关着时 loop_run 没注册，复杂档不能注入要调 loop_run 的指令或放宽预算。 */
  isLoopEnabled?: () => boolean;
}

export function createDesktopToolGuardFactory(
  options: DesktopToolGuardOptions = {},
): ExtensionFactory {
  const config = resolveToolGuard(options.env ?? process.env);
  const isEnabled = () => config.enabled && (options.enabled ? options.enabled() : true);
  /** 派活闸门（默认关闭）：关着时下面两段连路径都不解析。开关 `PIFORGE_DELEGATE`。 */
  const delegateGate = isDelegateEnabled(options.env ?? process.env);

  const env = options.env ?? process.env;
  const readGuardSettings = (): ToolGuardSettings | undefined => {
    if (!options.agentDir) return undefined;
    try {
      return readDesktopSettings(options.agentDir).toolGuard;
    } catch {
      return undefined;
    }
  };

  return (pi: ExtensionAPI) => {
    const tracker = createParallelTracker(config.maxParallel);
    let normalLimits: { softLimit: number; hardLimit: number } = {
      softLimit: TURN_BUDGET.softLimit,
      hardLimit: TURN_BUDGET.hardLimit,
    };
    let loopLimits: { softLimit: number; hardLimit: number } = {
      softLimit: LOOP_TURN_BUDGET.softLimit,
      hardLimit: LOOP_TURN_BUDGET.hardLimit,
    };
    let loopActive = false;
    let turnBudget = createTurnBudgetTracker();
    /** 本轮已消耗 tokens（input + output + cacheRead + cacheWrite，来自 message_end）与档位上限（仅复杂档启用）。 */
    let turnTokens = 0;
    let turnTokenCap = 0;
    let activeHardLimit: number = TURN_BUDGET.hardLimit;
    const refreshBudget = (): void => {
      const settings = readGuardSettings();
      normalLimits = resolveTurnBudget(env, settings);
      loopLimits = resolveLoopTurnBudget(env, settings);
      const limits = loopActive ? loopLimits : normalLimits;
      activeHardLimit = limits.hardLimit;
      turnBudget = createTurnBudgetTracker(limits.softLimit, limits.hardLimit);
    };
    refreshBudget();
    const stats = emptyToolGuardStats();
    /** 单调用脚本提醒每轮只发一次：重复提醒只是噪音（与并行提醒同一口径）。 */
    let singleCallHinted = false;
    /** 本轮已放行的单调用脚本数；第二个起直接 block，逼模型合并。 */
    let singleCallCount = 0;
    /** toolCallId → 待追加到该条结果尾部的提示（并行提醒 / 轮预算提醒）。 */
    const pendingAdvisory = new Map<string, string[]>();

    const appendAdvisory = (toolCallId: string, text: string): void => {
      const list = pendingAdvisory.get(toolCallId);
      if (list) list.push(text);
      else pendingAdvisory.set(toolCallId, [text]);
    };

    // 每用户轮开始复位预算计数；工具结果触发的继续循环不会重置。
    pi.on("before_agent_start", (_event, ctx) => {
      // 普通对话的复杂档：本轮直接走 loop 预算，不再等首次调 loop_run 才放宽。
      const requestedTier = getActiveLoopTier(sessionIdOf(ctx));
      const tier =
        requestedTier === "complex" && (options.isLoopEnabled?.() ?? true) ? "complex" : "default";
      loopActive = tier === "complex";
      turnTokens = 0;
      turnTokenCap = tier === "complex" ? loopTierLimits("complex").tokenCap : 0;
      refreshBudget();
      singleCallHinted = false;
      singleCallCount = 0;
      if (tier === "complex") {
        return {
          message: {
            customType: "loop-tier",
            content: loopTierDirective(tier),
            display: false,
          },
        };
      }
    });

    // 记本轮已消耗 tokens：assistant 的 usage 在 message_end 落定。
    pi.on("message_end", (event) => {
      const message = event.message as {
        role?: string;
        usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
      };
      if (message?.role !== "assistant" || !message.usage) return;
      const u = message.usage;
      turnTokens += (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    });

    pi.on("tool_call", (event, ctx) => {
      // A 主闸（派活闸门）：写类工具落盘前问一次「这轮跨目录了没、派活了没」。
      // 非 null 就是工具错误，用 pi 原来的 `{block, reason}` 形态返回，不新造错误类型。
      if (delegateGate) {
        const sessionId = sessionIdOf(ctx);
        if (looksDelegated(event.toolName, event.input)) noteDelegated(sessionId);
        for (const path of writeToolPaths(event.toolName, event.input)) {
          const reason = guardWrite({ sessionId, path }, options.env ?? process.env);
          if (reason) return { block: true, reason };
        }
      }
      if (!isEnabled()) return;

      // 持续跑档的 tokenCap：超了就真拦下顶层调用，不再靠模型自觉。
      if (turnTokenCap > 0 && turnTokens >= turnTokenCap && !event.parentToolCallId) {
        stats.turnBudgetHits += 1;
        return { block: true, reason: turnTokenBudgetHint(turnTokens, turnTokenCap) };
      }

      if (isShellTool(event.toolName)) {
        const outcome = guardShellTimeout(event.input as Record<string, unknown>, config);
        if (outcome?.action === "defaulted") stats.defaulted += 1;
        else if (outcome?.action === "clamped") stats.clamped += 1;
        else if (outcome?.action === "repaired") stats.repaired += 1;
      }

      // 硬上限（默认 24；持续跑/loop 轮 120）：到顶就真的拦下顶层调用，不只是往结果尾部贴提醒。
      if (!event.parentToolCallId && activeHardLimit > 0 && turnBudget.used >= activeHardLimit) {
        stats.turnBudgetHits += 1;
        return {
          block: true,
          reason: `[tool-guard] 本轮 ${activeHardLimit} 次调用已用完：停止新的探测，先交付可验证的结论与剩余待办，留给下一轮继续。`,
        };
      }

      if (event.toolName === CODEMODE_TOOL_NAME && !event.parentToolCallId) {
        const code = String((event.input as Record<string, unknown>).code ?? "");
        const serial = /^\s*\/\/\s*serial\b/m.test(code);
        if (countScriptToolCalls(code) <= 1 && !serial) {
          stats.singleCallScripts += 1;
          if (singleCallCount >= 1) {
            stats.singleCallBlocks += 1;
            return { block: true, reason: CODEMODE_SINGLE_CALL_BLOCK_HINT };
          }
          singleCallCount += 1;
          if (!singleCallHinted) {
            singleCallHinted = true;
            stats.singleCallHints += 1;
            appendAdvisory(event.toolCallId, CODEMODE_SINGLE_CALL_HINT);
          }
        }
      }

      const budgetHint = turnBudget.use(Boolean(event.parentToolCallId));
      if (budgetHint) {
        appendAdvisory(event.toolCallId, budgetHint);
        if (budgetHint.includes("已用完")) stats.turnBudgetHits += 1;
        else stats.turnSelfChecks += 1;
      }

      // loop 轮次（loop_run / iteration_start 之后）切到 loop 上限；本轮计数从 loop 重新起算。
      if (LOOP_ENTRY_TOOL_NAMES.includes(event.toolName)) {
        loopActive = true;
        activeHardLimit = loopLimits.hardLimit;
        turnBudget = createTurnBudgetTracker(loopLimits.softLimit, loopLimits.hardLimit);
      }

      const advisory = tracker.begin(event.toolCallId, Boolean(event.parentToolCallId));
      if (advisory) {
        appendAdvisory(event.toolCallId, advisory);
        stats.advisories += 1;
      }
    });

    pi.on("tool_result", (event, ctx) => {
      tracker.end(event.toolCallId);
      if (tracker.peakParallel > stats.peakParallel) stats.peakParallel = tracker.peakParallel;
      // 落盘成功才记账：被拦下 / 报错的调用不该占掉一个目录跨度。
      if (delegateGate && !event.isError) {
        const sessionId = sessionIdOf(ctx);
        for (const path of writeToolPaths(event.toolName, event.input)) noteTouch({ sessionId, path });
      }
      if (!isEnabled()) return;

      const extra: string[] = [];
      const advisories = pendingAdvisory.get(event.toolCallId);
      if (advisories) {
        pendingAdvisory.delete(event.toolCallId);
        extra.push(...advisories);
      }
      if (event.isError && isTimeoutError(textOf(event.content))) {
        extra.push(TIMEOUT_HINT);
        stats.timeoutHints += 1;
      }
      if (extra.length === 0) return;
      return {
        content: [...event.content, { type: "text" as const, text: extra.join("\n\n") }],
      };
    });

    pi.on("session_shutdown", () => {
      if (process.env.PIFORGE_DEBUG_TOOL_GUARD === "1") {
        console.log("[tool-guard]", stats);
      }
    });
  };
}

export function desktopToolGuardInlineExtension(
  options: DesktopToolGuardOptions = {},
): InlineExtension {
  return {
    name: "desktop-tool-guard",
    factory: createDesktopToolGuardFactory(options),
  };
}
