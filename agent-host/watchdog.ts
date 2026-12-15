/**
 * 无进展看门狗（Watchdog）+ 结构化状态通知。
 *
 * 硬约束（本文件的全部存在意义）：
 *   1. 纯程序层：`setInterval` + 状态机 + 内存队列。**没有任何模型调用**，
 *      也不 import 任何模型/会话发送接口 —— 这个模块连 `prompt()` 都碰不到；
 *   2. 绝不注入 prompt：通知只写进本模块的 `notices` 环形队列，通过
 *      `watchdog.status`（只读 RPC）给 Renderer 拉取，主 Agent 的
 *      system prompt / 对话历史 / 会话 JSONL 一个字节都不会被改写；
 *   3. 不阻塞主流程：观察者是同步的「读事件 → 更新计数」，扫描在独立定时器里
 *      跑（`.unref()`，不会拖住进程退出），主流程不 sleep、不轮询、不等待；
 *   4. 开关默认开启；`PIFORGE_WATCHDOG=0` 时既不建定时器也不记状态，
 *      `getWatchdogSnapshot()` 只回 `{ enabled: false, tasks: [], notices: [] }`，
 *      系统行为与改动前完全一致。
 */
import type {
  InterventionResult,
  StatusNotice,
  StatusNoticeKind,
  WatchdogAwaiting,
  WatchdogConfigView,
  WatchdogSnapshot,
  WatchdogTaskStatus,
  WatchdogTaskView,
  WatchdogVerdict,
} from "../contract/domains/watchdog.ts";
import {
  describeSuspectedBlocker,
  ProgressTracker,
  toolDurationBaseline,
  type ProgressEvent,
  type TaskProgress,
} from "./progress-tracker.ts";
import {
  buildInterventionMessage,
  checkIntervention,
  type InterventionAction,
  type InterventionDelivery,
  type InterventionGuardResult,
} from "./intervention.ts";
import {
  DEFAULT_WATCHDOG_LOCALE,
  normalizeWatchdogLocale,
  watchdogText,
  type WatchdogLocale,
} from "./watchdog-text.ts";

export interface WatchdogConfig {
  enabled: boolean;
  /** 扫描周期。 */
  tickMs: number;
  /** 多久没有有效进展算「疑似卡顿」。 */
  stallMs: number;
  /** 连续多少次扫描无进展才升级成 stalled。 */
  stallScans: number;
  /** 升级后的退避重复通知间隔，用完之后标 failed。 */
  backoffMs: number[];
  /** 通知队列上限（只保留最近这么多条）。 */
  noticeLimit: number;
}

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  enabled: true,
  // 5s 扫描 + 连续 2 次超阈值 → 默认约 100s 亮红灯。90s 是运行期可调的**最低档**：
  // 再低就会把正常的长工具调用（大文件读写、慢测试）当卡顿，红灯失去意义。
  tickMs: 5_000,
  stallMs: 90_000,
  stallScans: 2,
  backoffMs: [30_000, 60_000, 120_000],
  noticeLimit: 50,
};

/** failed 只是界面标记：这么久没有新事件就自动收尾，不让红灯一直挂着。 */
const FAILED_EXPIRE_MS = 10 * 60_000;

function readBooleanFlag(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (["0", "false", "off", "no", "disable", "disabled"].includes(value)) return false;
  if (["1", "true", "on", "yes", "enable", "enabled"].includes(value)) return true;
  return null;
}

function readPositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** 环境变量 → 配置。默认全开，值非法时回落到默认值（不抛错、不阻断启动）。 */
export function resolveWatchdogConfig(
  env: Record<string, string | undefined> = process.env,
): WatchdogConfig {
  return {
    ...DEFAULT_WATCHDOG_CONFIG,
    enabled: readBooleanFlag(env.PIFORGE_WATCHDOG) ?? DEFAULT_WATCHDOG_CONFIG.enabled,
    tickMs: readPositiveInt(env.PIFORGE_WATCHDOG_TICK_MS) ?? DEFAULT_WATCHDOG_CONFIG.tickMs,
    stallMs: readPositiveInt(env.PIFORGE_WATCHDOG_STALL_MS) ?? DEFAULT_WATCHDOG_CONFIG.stallMs,
    stallScans:
      readPositiveInt(env.PIFORGE_WATCHDOG_STALL_SCANS) ?? DEFAULT_WATCHDOG_CONFIG.stallScans,
  };
}

/** 运行期可调阈值区间（UI 下拉框只能落在这个范围内，90s 为最低档）。 */
export const WATCHDOG_STALL_MS_MIN = 90_000;
export const WATCHDOG_STALL_MS_MAX = 600_000;

let config: WatchdogConfig = resolveWatchdogConfig();
/** 可注入时钟：单测里推进时间不必真的等 90 秒。 */
let clock: () => number = Date.now;
/**
 * UI 语言：Host 生成的**给人看**的句子（结论 / 疑似阻塞点 / 通知 / 介入回执）按它出句。
 *
 * 由 RPC 层在每次 `watchdog.status` / `agent.intervene` 前用请求参数刷新；
 * 默认 zh-CN = 改动前的 Host 行为（不传 locale 的老客户端拿到的仍是原来的中文）。
 * 这里只影响措辞，不影响任何判定阈值与计时。
 */
let locale: WatchdogLocale = DEFAULT_WATCHDOG_LOCALE;

/** 归一化并记住 UI 语言；非法值忽略，返回当前生效值（便于日志 / 单测）。 */
export function setWatchdogLocale(next: unknown): WatchdogLocale {
  const normalized = normalizeWatchdogLocale(next);
  if (normalized) locale = normalized;
  return locale;
}
let tracker = new ProgressTracker(clock);
let timer: ReturnType<typeof setInterval> | null = null;
let noticeSeq = 0;
const notices: StatusNotice[] = [];
const sessionCwd = new Map<string, string>();

/** 只读配置快照（给 UI 展示「已 N 秒无进展」里的 N）。 */
export function getWatchdogConfigView(): WatchdogConfigView {
  return {
    tickMs: config.tickMs,
    stallMs: config.stallMs,
    stallScans: config.stallScans,
    backoffMs: [...config.backoffMs],
  };
}

export function isWatchdogEnabled(): boolean {
  return config.enabled;
}

/**
 * 运行期调整「多久无有效进展算卡顿」（`watchdog.configure` 的唯一业务逻辑）。
 *
 * 只写内存配置：不重建定时器、不重置任务、不写任何文件，也不产生通知；
 * 同时把 running 任务的 staleScans 清零，让新阈值在下一个 tick 立即生效。
 */
export function setWatchdogStallMs(stallMs: number): WatchdogConfigView {
  const requested = Math.round(stallMs);
  if (!Number.isFinite(requested)) throw new RangeError("stallMs must be a finite number");
  const clamped = Math.min(WATCHDOG_STALL_MS_MAX, Math.max(WATCHDOG_STALL_MS_MIN, requested));
  config = { ...config, stallMs: clamped };
  for (const task of tracker.activeTasks()) {
    if (task.status === "running") task.staleScans = 0;
  }
  return getWatchdogConfigView();
}

function pushNotice(
  kind: StatusNoticeKind,
  task: TaskProgress,
  now: number,
  repeat: number,
  overrides?: { message?: string },
): StatusNotice {
  noticeSeq += 1;
  // 并发时取「任务级无进展」与「最久工具无输出」的更久者，通知里的数字才是真实等待时长。
  const idleSeconds = Math.max(
    Math.max(0, Math.round((now - task.lastActivityAt) / 1000)),
    ProgressTracker.toolIdleSeconds(task, now),
  );
  const blocker = describeSuspectedBlocker(task, now, locale);
  const message =
    kind === "stalled"
      ? repeat === 0
        ? watchdogText(locale, "notice.stalled.first", { idle: idleSeconds })
        : watchdogText(locale, "notice.stalled.repeat", { repeat, idle: idleSeconds })
      : kind === "recovered"
        ? watchdogText(locale, "notice.recovered", { idle: idleSeconds })
        : watchdogText(locale, "notice.failed", { idle: idleSeconds });
  const notice: StatusNotice = {
    type: kind,
    task_id: task.taskId,
    session_id: task.sessionId,
    ...(task.cwd ? { cwd: task.cwd } : {}),
    last_activity_ts: task.lastActivityAt,
    idle_seconds: idleSeconds,
    completed_steps: task.completedSteps,
    last_success_action: task.lastSuccessAction,
    suspected_blocker: blocker,
    level: "low",
    seq: noticeSeq,
    created_at: now,
    repeat,
    message,
  };
  if (overrides?.message) notice.message = overrides.message;
  notices.push(notice);
  if (notices.length > config.noticeLimit) notices.splice(0, notices.length - config.noticeLimit);
  task.noticeCount += 1;
  return notice;
}

/**
 * 一次扫描。导出是为了单测能直接推进时间，不必真的等 90 秒。
 * 返回本次新产生的通知（正常情况下调用方忽略它，队列才是真正的投递口）。
 */
export function runWatchdogTick(now: number = clock()): StatusNotice[] {
  if (!config.enabled) return [];
  const emitted: StatusNotice[] = [];
  for (const task of tracker.allTasks()) {
    if (task.status === "failed" && now - task.lastActivityAt >= FAILED_EXPIRE_MS) {
      task.status = "completed";
      task.nextNoticeAt = null;
    }
  }
  for (const task of tracker.activeTasks()) {
    // 并发：只要有一个工具超阈，就算「卡住」。
    const blockedTool = ProgressTracker.hasBlockedTool(task, now, config.stallMs);
    if (task.status === "running") {
      // 等用户确认/审批是合法等待：不计停滞，也不发告警。
      if (task.awaitingUser) {
        task.staleScans = 0;
        continue;
      }
      // 跟面板结论（deriveVerdict）走同一套判据，避免「面板说正常、这边亮红灯」。
      if (deriveVerdict(task, now, config).decision !== "intervene") {
        task.staleScans = 0;
        continue;
      }
      task.staleScans += 1;
      // 任务级无进展 → 需要连续 stallScans 次确认；
      // 单个工具已超阈 → 它已经比阈值还久没输出了，第一次扫描就升级。
      const needed = blockedTool ? 1 : config.stallScans;
      if (task.staleScans < needed) continue;
      // 升级 stalled + 首次通知。
      task.status = "stalled";
      task.repeats = 0;
      emitted.push(pushNotice("stalled", task, now, 0));
      task.nextNoticeAt = now + (config.backoffMs[0] ?? config.stallMs);
      continue;
    }
    // stalled：按 [30s, 60s, 120s] 退避重复，用完再标 failed。
    if (task.nextNoticeAt !== null && now >= task.nextNoticeAt) {
      if (task.repeats < config.backoffMs.length) {
        task.repeats += 1;
        emitted.push(pushNotice("stalled", task, now, task.repeats));
        const nextDelay =
          config.backoffMs[task.repeats] ?? config.backoffMs[config.backoffMs.length - 1] ?? config.stallMs;
        task.nextNoticeAt = now + nextDelay;
      } else {
        task.status = "failed";
        task.nextNoticeAt = null;
        emitted.push(pushNotice("failed", task, now, task.repeats));
      }
    }
  }
  return emitted;
}

function ensureTimer(): void {
  if (!config.enabled || timer) return;
  timer = setInterval(() => {
    try {
      runWatchdogTick();
    } catch (error) {
      // 看门狗自己绝不能把 Host 拖死。
      console.error("[watchdog] tick failed:", error);
    }
  }, config.tickMs);
  // 不阻止进程退出。
  timer.unref?.();
}

function stopTimer(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

/** 会话起步时登记 cwd（仅用于通知/UI 归属，不参与判定）。 */
export function registerWatchSession(sessionId: string, cwd?: string): void {
  if (!config.enabled || !sessionId) return;
  if (cwd) sessionCwd.set(sessionId, cwd);
  ensureTimer();
}

/** 会话的工作目录：派活兜底要用它开子 Agent 的工作区。 */
export function sessionCwdOf(sessionId: string): string | undefined {
  return sessionCwd.get(sessionId);
}

export function forgetWatchSession(sessionId: string): void {
  if (!config.enabled || !sessionId) return;
  tracker.forgetSession(sessionId);
  sessionCwd.delete(sessionId);
}

/** 本轮被放弃（用户点结束 / 宿主强杀僵尸流）：立刻收尾，别让红灯挂到下次 agent_start。 */
export function endWatchSession(sessionId: string): void {
  if (!config.enabled || !sessionId) return;
  tracker.endTask(sessionId, "completed");
}

/**
 * 观测一条 pi 事件。**唯一的写入口**，同步、O(1)、无 IO：
 * 调用方（rpc-manager）在转发事件前顺手调一下即可，不会影响事件流本身。
 */
export function observeAgentEvent(sessionId: string, event: ProgressEvent): void {
  if (!config.enabled || !sessionId) return;
  ensureTimer();
  const observed = tracker.observe(sessionId, event, sessionCwd.get(sessionId));
  if (!observed) return;
  if (observed.recovered) pushNotice("recovered", observed.task, clock(), 0);
}

/** 扩展 UI 对话框（确认/审批/提问）挂起 = 在等用户，不算卡顿。 */
export function noteUserWaiting(sessionId: string, waiting: boolean): void {
  if (!config.enabled || !sessionId) return;
  tracker.markUserWaiting(sessionId, waiting);
}

/** 现在在等谁：有工具在跑就是等工具，否则就是等模型出 token。 */
export function deriveAwaiting(task: TaskProgress): WatchdogAwaiting {
  if (task.awaitingUser) return "user";
  return task.runningTools.length > 0 ? "tool" : "model";
}

/**
 * 从既有观测信号推出「该不该介入」——纯函数，无副作用，不碰模型。
 *
 * 判据顺序（改之前先想清楚为什么是这个顺序）：
 *   1. 已经 failed                        → intervene；
 *   2. 工具还在吐输出                     → wait（管了只会打断正常长任务）；
 *   3. 出现重复调用                       → intervene（最典型的空转）；
 *   4. 还没到该工具的历史中位耗时         → wait（相对基线，不用绝对秒数）；
 *   5. 沉默超过阈值（有输出或没输出都算） → intervene；
 *   6. 其余                               → wait，并给出「还能等几秒」。
 */
export function deriveVerdict(
  task: TaskProgress,
  now: number,
  cfg: WatchdogConfig = config,
): WatchdogVerdict {
  const idleSeconds = Math.max(0, Math.round((now - task.lastActivityAt) / 1000));
  const stallSeconds = Math.round(cfg.stallMs / 1000);

  const lastSuccess = task.lastSuccessAction ?? watchdogText(locale, "verdict.none");

  if (task.status === "completed") {
    return {
      decision: "done",
      headline: watchdogText(locale, "verdict.completed"),
      evidence: [watchdogText(locale, "verdict.lastSuccess", { action: lastSuccess })],
    };
  }
  if (task.status === "failed") {
    return {
      decision: "intervene",
      headline: watchdogText(locale, "verdict.failed", { idle: idleSeconds }),
      evidence: [
        watchdogText(locale, "verdict.backoffExhausted", { stall: stallSeconds }),
        watchdogText(locale, "verdict.lastSuccess", { action: lastSuccess }),
      ],
    };
  }

  // 沉默最久的那个工具决定「卡在哪个工具」。
  if (task.awaitingUser) {
    return {
      decision: "you",
      headline: watchdogText(locale, "verdict.waitingUser"),
      evidence: [watchdogText(locale, "verdict.lastSuccess", { action: lastSuccess })],
    };
  }
  const pending = [...task.runningTools].sort((a, b) => a.lastOutputAt - b.lastOutputAt)[0] ?? null;

  if (!pending) {
    // 没有工具在跑 = 在等模型出 token。
    if (idleSeconds * 1000 <= cfg.stallMs) {
      return {
        decision: "wait",
        headline: watchdogText(locale, "verdict.waitModel", {
          idle: idleSeconds,
          stall: stallSeconds,
        }),
        evidence: [],
      };
    }
    return {
      decision: "intervene",
      headline: watchdogText(locale, "verdict.modelSilent", {
        idle: idleSeconds,
        stall: stallSeconds,
      }),
      evidence: [
        watchdogText(locale, "verdict.noProgressNoTool"),
        watchdogText(locale, "verdict.lastSuccess", { action: lastSuccess }),
      ],
    };
  }

  const silentMs = Math.max(0, now - pending.lastOutputAt);
  const silentSeconds = Math.round(silentMs / 1000);
  const baseline = toolDurationBaseline(pending.name);
  const tool = pending.name;
  const evidence: string[] = [
    watchdogText(locale, "verdict.toolSilent", {
      tool,
      silent: silentSeconds,
      stall: stallSeconds,
    }),
  ];
  if (baseline) {
    evidence.push(
      watchdogText(locale, "verdict.baseline", {
        median: Math.round(baseline.medianMs / 1000),
        samples: baseline.samples,
      }),
    );
  }
  if (task.duplicateAttempts > 0) {
    evidence.push(watchdogText(locale, "verdict.duplicates", { count: task.duplicateAttempts }));
  }

  if (pending.hasOutput && silentMs < cfg.stallMs) {
    return {
      decision: "wait",
      headline: watchdogText(locale, "verdict.stillOutputting", { tool }),
      evidence,
    };
  }
  if (task.duplicateAttempts > 0 && silentMs * 2 >= cfg.stallMs) {
    return {
      decision: "intervene",
      headline: watchdogText(locale, "verdict.repeatSkip", { tool }),
      evidence,
    };
  }
  if (baseline && silentMs < Math.max(cfg.stallMs, baseline.medianMs * 2)) {
    return {
      decision: "wait",
      headline: watchdogText(locale, "verdict.withinBaseline", { tool, silent: silentSeconds }),
      evidence,
    };
  }
  if (silentMs > cfg.stallMs) {
    return {
      decision: "intervene",
      headline: watchdogText(locale, "verdict.overThreshold", { tool, silent: silentSeconds }),
      evidence,
    };
  }
  return {
    decision: "wait",
    headline: watchdogText(locale, "verdict.stillWaiting", {
      tool,
      silent: silentSeconds,
      left: Math.max(0, stallSeconds - silentSeconds),
    }),
    evidence,
  };
}

function toView(task: TaskProgress, now: number): WatchdogTaskView {
  const tools = task.runningTools.map((tool) => {
    const idleMs = Math.max(0, now - tool.lastOutputAt);
    return {
      toolCallId: tool.toolCallId,
      name: tool.name,
      startedAt: tool.startedAt,
      runningSeconds: Math.max(0, Math.round((now - tool.startedAt) / 1000)),
      idleSeconds: Math.round(idleMs / 1000),
      hasOutput: tool.hasOutput,
      overThreshold: idleMs > config.stallMs,
    };
  });
  const toolIdleSeconds = ProgressTracker.toolIdleSeconds(task, now);
  const progressIdle = Math.max(0, Math.round((now - task.lastActivityAt) / 1000));
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    ...(task.cwd ? { cwd: task.cwd } : {}),
    status: task.status,
    startedAt: task.startedAt,
    lastActivityAt: task.lastActivityAt,
    lastAttemptAt: task.lastAttemptAt,
    lastLivenessAt: task.lastLivenessAt,
    // 展示用：任务级与工具级取更久的那一个（并发卡住时不会显示成 0 秒）。
    idleSeconds: Math.max(progressIdle, toolIdleSeconds),
    activeToolCount: tools.length,
    toolIdleSeconds,
    tools: tools.slice(0, 8),
    completedSteps: task.completedSteps,
    attempts: task.attempts,
    failedAttempts: task.failedAttempts,
    duplicateAttempts: task.duplicateAttempts,
    lastSuccessAction: task.lastSuccessAction,
    lastError: task.lastError,
    suspectedBlocker: describeSuspectedBlocker(task, now, locale),
    pendingTool: task.pendingTool,
    noticeCount: task.noticeCount,
    interventionCount: task.interventions,
    lastInterventionAt: task.lastInterventionAt,
    awaiting: deriveAwaiting(task),
    verdict: deriveVerdict(task, now),
  };
}

/** 只读快照：UI 每秒拉一次，Host 侧不做任何写操作。 */
export function getWatchdogSnapshot(now: number = clock()): WatchdogSnapshot {
  if (!config.enabled) return { enabled: false, config: null, tasks: [], notices: [] };
  return {
    enabled: true,
    config: getWatchdogConfigView(),
    tasks: tracker.allTasks().map((task) => toView(task, now)),
    notices: [...notices],
  };
}

/** `get_task_status(task_id)`：A/B 需求的只读查询口。 */
export function getTaskStatus(taskId: string, now: number = clock()): WatchdogTaskView | null {
  if (!config.enabled) return null;
  const task = tracker.getTask(taskId);
  return task ? toView(task, now) : null;
}

/** 某个会话当前任务的只读视图（UI 面板与介入前校验用）。 */
export function getSessionTaskView(
  sessionId: string,
  now: number = clock(),
): WatchdogTaskView | null {
  if (!config.enabled || !sessionId) return null;
  const task = tracker.taskOf(sessionId);
  return task ? toView(task, now) : null;
}

/**
 * 介入前的守卫：防重复点击、防刷屏、防对已完成任务下手。
 * 纯判定，不产生任何副作用。
 */
export function guardIntervention(
  sessionId: string,
  actionType: InterventionAction,
  now: number = clock(),
): InterventionGuardResult {
  if (!config.enabled) return { allowed: true };
  const task = tracker.taskOf(sessionId);
  return checkIntervention({
    actionType,
    taskStatus: task?.status ?? null,
    now,
    lastInterventionAt: task?.lastInterventionAt ?? null,
    lastInterventionAction: task?.lastInterventionAction ?? null,
    interventions: task?.interventions ?? 0,
  });
}

/** 介入指令的原文（`ask` 需要拼上最后成功动作）。 */
export function interventionMessage(
  sessionId: string,
  actionType: InterventionAction,
): string {
  const task = tracker.taskOf(sessionId);
  return buildInterventionMessage(actionType, task?.lastSuccessAction ?? null);
}

/**
 * 守卫拒绝原因的本地化文案：`checkIntervention` 只回 reason code + 中文兜底，
 * 措辞在这里按当前语言重新出句（Host 是唯一出句方，UI 不做二次翻译）。
 */
function guardDetailText(reason: string | undefined, sessionId: string): string | undefined {
  if (reason === "no_active_task") return watchdogText(locale, "guard.noActiveTask");
  if (reason === "too_many") {
    const count = tracker.taskOf(sessionId)?.interventions ?? 0;
    return watchdogText(locale, "guard.tooMany", { count });
  }
  if (reason === "duplicate") return watchdogText(locale, "guard.duplicate");
  return undefined;
}

/**
 * 介入后强制重置看门狗：状态回 running、退避/扫描计数清零、
 * 活动时间重计，并发一条 `recovered` 通知作为审计痕迹。
 *
 * 注意：这里只改看门狗自己的内存状态，**不碰会话历史**；
 * 真正写进对话的是调用方已经注入的那条介入指令。
 */
export function resetWatchdogAfterIntervention(
  sessionId: string,
  actionType: InterventionAction,
  now: number = clock(),
): WatchdogTaskView | null {
  if (!config.enabled) return null;
  const task = tracker.markIntervened(sessionId, actionType, now);
  return task ? toView(task, now) : null;
}

/** 单测 / 调试用：整体重置（定时器、队列、任务）。 */
export function resetWatchdogForTest(next?: Partial<WatchdogConfig>): void {
  stopTimer();
  tracker.clear();
  notices.length = 0;
  noticeSeq = 0;
  sessionCwd.clear();
  config = { ...DEFAULT_WATCHDOG_CONFIG, ...next };
}

/** 单测用：注入伪时钟（会重建 tracker，保证时间基准一致）。 */
export function setWatchdogClockForTest(now: () => number): void {
  clock = now;
  tracker = new ProgressTracker(clock);
}

/** 单测用：临时替换配置（不重建定时器）。 */
export function setWatchdogConfigForTest(partial: Partial<WatchdogConfig>): void {
  config = { ...config, ...partial };
}

/** 单测用：当前任务状态快照（不经过 JSON 归一）。 */
export function watchTaskForTest(sessionId: string): TaskProgress | undefined {
  return tracker.taskOf(sessionId);
}

/** 单测用：显式启动定时器（验证「关闭时不建定时器」）。 */
export function watchdogTimerActiveForTest(): boolean {
  return timer !== null;
}

/** Host 关闭时停掉扫描定时器。 */
export function stopWatchdogTimer(): void {
  stopTimer();
}

export function stopWatchdogForTest(): void {
  stopTimer();
}

export function taskStatusLabel(status: WatchdogTaskStatus): string {
  switch (status) {
    case "running":
      return watchdogText(locale, "status.running");
    case "stalled":
      return watchdogText(locale, "status.stalled");
    case "failed":
      return watchdogText(locale, "status.failed");
    default:
      return watchdogText(locale, "status.completed");
  }
}

/** `agent.intervene` 只需要会话具备这两个能力（便于单测注入假会话）。 */
export interface InterventionTarget {
  deliverIntervention(message: string): Promise<{ delivered: InterventionDelivery }>;
  /** 打断当前正在跑的工具；缺省时「强制跳过」只投递不打断。 */
  abortCurrentTool?(): void;
}

/**
 * 一次人工介入的完整编排：守卫 → 拼文案 → 注入 → 重置看门狗。
 *
 * 这个函数是 `agent.intervene` 的全部业务逻辑（server.ts 只负责参数校验），
 * 因此可以脱离真实 Agent 做单测：传一个假会话就能验证「队列收到了什么」
 * 以及「状态确实回到了 running」。
 */
export async function performIntervention(input: {
  sessionId: string;
  actionType: InterventionAction;
  session: InterventionTarget;
  now?: number;
}): Promise<InterventionResult> {
  const accepted = acceptIntervention(input);
  if (!accepted.ok) return accepted;
  // 投递可能要等当前工具跑完（steer 在 turn 边界才落地），这一步不进 UI 的等待链。
  const { delivered } = await input.session.deliverIntervention(accepted.message);
  return { ...accepted, delivered };
}

/**
 * 受理阶段（同步）：守卫 → 拼文案 → 重置看门狗，**不等投递**。
 *
 * 为什么要拆：真实投递延迟由正在跑的工具决定（可能三分钟），
 * UI 的「发送中…」不该被它绑住。`agent.intervene` 用这个拿回执，
 * 再把 `deliverIntervention` 丢到后台。
 */
export function acceptIntervention(input: {
  sessionId: string;
  actionType: InterventionAction;
  now?: number;
}): InterventionResult {
  const { sessionId, actionType } = input;
  const at = input.now ?? clock();

  if (!config.enabled) {
    // 开关关闭时不发任何东西，也不假装重置。
    return {
      ok: false,
      actionType,
      delivered: "queue",
      message: "",
      task: null,
      rejected: "no_active_task",
      detail: watchdogText(locale, "intervene.disabled"),
    };
  }

  const guard = guardIntervention(sessionId, actionType, at);
  if (!guard.allowed) {
    return {
      ok: false,
      actionType,
      delivered: "queue",
      message: "",
      task: getSessionTaskView(sessionId, at),
      ...(guard.reason ? { rejected: guard.reason } : {}),
      ...(guard.detail
        ? { detail: guardDetailText(guard.reason, sessionId) ?? guard.detail }
        : {}),
    };
  }

  const message = interventionMessage(sessionId, actionType);
  // 受理即重置（红灯立刻变绿）；投递在后台继续。
  const task = resetWatchdogAfterIntervention(sessionId, actionType, at);
  return {
    ok: true,
    accepted: true,
    actionType,
    // 真实通路由 performIntervention 覆盖；单独受理时按最保守的「排队」回报。
    delivered: "queue",
    message,
    task,
    detail: watchdogText(
      locale,
      actionType === "skip" ? "intervene.accepted.skip" : "intervene.accepted.ask",
    ),
  };
}
