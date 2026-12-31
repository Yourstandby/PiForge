import { existsSync } from "fs";
import { unlink } from "fs/promises";
import { randomUUID } from "node:crypto";
import {
  createBashTool,
  createHostAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  SessionManager,
  type SessionEntry,
  type ToolDefinition,
} from "./sdk-adapter.ts";
import type { AgentSessionLike, ToolInfo } from "../lib/pi-types.ts";
import {
  DEFAULT_AGENT_MODE,
  DEFAULT_TOOL_PRESET,
  effectiveToolsForMode,
  isAgentMode,
  isToolPreset,
  type AgentMode,
  type ToolPreset,
  toolNamesForPreset,
} from "../lib/approval-policy.ts";
import { ExtensionUiBridge } from "./extension-ui-bridge.ts";
import { desktopApprovalInlineExtension, type AgentModeRef } from "./desktop-approval-extension.ts";
import { createDesktopAttributionExtension } from "./desktop-attribution-extension.ts";
import { desktopLtmInlineExtension } from "./desktop-ltm-extension.ts";
import { readDesktopSettings, type CodemodeMode } from "../lib/desktop-settings.ts";
import { selectLaneTools } from "./collab-tool-policy.ts";
import { setActiveLoopTier } from "../lib/loop-tier.ts";
import { hydrateLane, recordLane } from "./collab-lane-store.ts";
import { laneFor, switchLane } from "./collab-lane.ts";
import { closeSeatQueue } from "./board-dispatch.ts";
import { finishSoloLane } from "./collab-solo.ts";
import type { RunnerExec } from "./neutral-runner.ts";
import { readSessionUsage } from "./session-usage.ts";
import { resolveModelCostCurrency } from "../lib/model-currency-server.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile) as unknown as (
  file: string,
  args: readonly string[],
  options: { cwd: string; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * 子进程执行：失败也要拿到退出码与 stderr —— 退出码本身就是证据，
 * 抛异常会让"verify 红了"变成"runner 崩了"。
 */
const runHostExec: RunnerExec = async (command, args, options) => {
  try {
    const result = await execFileAsync(command, args, { cwd: options.cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    return { code: 0, stdout: String(result.stdout), stderr: String(result.stderr) };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: typeof failure.stdout === "string" ? failure.stdout : "",
      stderr: typeof failure.stderr === "string" ? failure.stderr : String(error),
    };
  }
};

/** 切换泳道前的闸门要看的脏文件清单。读不出来就当作脏（宁可不切）。 */
async function dirtyWorktreeFiles(cwd: string): Promise<string[]> {
  const result = await runHostExec("git", ["status", "--porcelain"], { cwd });
  if (result.code !== 0) return ["<git status 读不出来>"];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim())
    .filter((line) => line.length > 0);
}

import { resolveContextFilesEnabled, resolveHandoffEnabled } from "../lib/project-settings.ts";
import { buildHandoffBlock } from "../lib/handoff.ts";
import { desktopRuntimeTools } from "./desktop-runtime-tools.ts";
import { desktopDedupeInlineExtension } from "./desktop-dedupe-extension.ts";
import { deepseekBillingInlineExtension } from "./deepseek-billing-extension.ts";
import { desktopToolGuardInlineExtension } from "./desktop-tool-guard-extension.ts";
import { desktopToolSchedulerInlineExtension } from "./desktop-tool-scheduler-extension.ts";
import { desktopFileOriginInlineExtension } from "./desktop-file-origin-extension.ts";
import { desktopCollabGuidanceInlineExtension } from "./desktop-collab-guidance-extension.ts";
import { desktopAutonomyInlineExtension } from "./desktop-autonomy-extension.ts";
import { desktopToolSearchAlignmentInlineExtension } from "./desktop-tool-search-alignment.ts";
import {
  applyCacheWarmingPolicy,
  describeCacheWarming,
  hasReplayablePrefix,
  warmPromptPrefix,
  type PrewarmResult,
} from "./cache-warming.ts";
import { canonicalToolOrder } from "./prompt-prefix.ts";
import { isLateStreamEvent, startsNewRun } from "./late-events.ts";
import {
  addPendingUserEcho,
  matchPendingUserEcho,
  prunePendingUserEchoes,
  undeliveredEchoes,
  userContentText,
  type PendingUserEcho,
} from "../lib/pending-user-echo.ts";
import { desktopProcessInlineExtension } from "./desktop-process-extension.ts";
import { desktopBgTaskInlineExtension } from "./desktop-bg-task-extension.ts";
import { desktopPowerShellInlineExtension } from "./desktop-powershell-extension.ts";
import { desktopDomainInlineExtension } from "./desktop-domain-extension.ts";
import {
  DOMAIN_LEGACY_TOOLS,
  resolveOnDemandDomains,
  setRuntimeOnDemandDomains,
} from "../lib/domain-tools.ts";
import { desktopOutputStyleInlineExtension } from "./desktop-output-style-extension.ts";
import { desktopLoopInlineExtension } from "./desktop-loop-extension.ts";
import { desktopAskInlineExtension } from "./desktop-ask-extension.ts";
import { desktopPlanInlineExtension } from "./desktop-plan-extension.ts";
import { desktopBrowserInlineExtension } from "./desktop-browser-extension.ts";
import { desktopTerminalInlineExtension } from "./desktop-terminal-extension.ts";
import { desktopCodemodeObserverInlineExtension } from "./desktop-codemode-observer-extension.ts";
import { desktopFileWriteInlineExtension } from "./desktop-file-write-extension.ts";
import { desktopSkillStatsInlineExtension } from "./desktop-skill-stats-extension.ts";
import { desktopImageInlineExtension } from "./desktop-image-extension.ts";
import { desktopDecisionInlineExtension } from "./desktop-decision-extension.ts";
import { desktopToolOutputInlineExtension } from "./desktop-tool-output-extension.ts";
import { desktopSubagentInlineExtension } from "./desktop-subagent-extension.ts";
import { desktopBoardInlineExtension } from "./desktop-board-extension.ts";
import { desktopFabricInlineExtension } from "./desktop-fabric-extension.ts";
import { desktopHerdrInlineExtension } from "./desktop-herdr-extension.ts";
import { desktopPluginInlineExtension } from "./desktop-plugin-extension.ts";
import { desktopOrchestratorInlineExtension } from "./desktop-orchestrator-extension.ts";
import { desktopCompactionInlineExtension } from "./desktop-compaction-extension.ts";
import { contextPagingEnabled, contextStoreDir } from "./context-paging.ts";
import { createImageHistoryPass } from "./image-history.ts";
import { compactionSummaryInstructions } from "./compaction-plan.ts";
import { compactSkipReason, compactSkipReasonFromError } from "./compaction-gate.ts";
import { describeContextBudget } from "./context-budget.ts";
import { auxToolAvailability } from "./aux-models.ts";
import { loadDesktopMcpConfig, readMcpConfig } from "../lib/mcp-config.ts";
import { desktopRustCoreGuidanceInlineExtension } from "./desktop-rust-core-guidance-extension.ts";
import { applyCoreExposureForMode, hasCoreMcpServer } from "./mcp-defaults.ts";
import { findLastAgentMode } from "./agent-mode-persistence.ts";
import { applyPendingSessionLeaf } from "./session-branch-state.ts";
import {
  branchEntriesToMessagesText,
  lastAssistantFromBranch,
  lastUserFromBranch,
  safeLtmAgentEndObserve,
  safeLtmPreCompactObserve,
} from "./ltm/observe-hooks.ts";
import { FollowUpQueue, type FollowUpQueueSnapshot, type QueuedFollowUp } from "./follow-up-queue.ts";
import { attachSessionStream, publishAgentSignal } from "./session-events.ts";
import { mirrorTurnAnswer } from "./board-mirror.ts";
import { mirrorUserPrompt } from "./board-task.ts";
import {
  endWatchSession,
  noteUserWaiting,
  observeAgentEvent,
  registerWatchSession,
  forgetWatchSession,
} from "./watchdog.ts";
import { acquireSessionLock, releaseSessionLock } from "./session-digest.ts";
import { appendCrewStatus } from "./crew-status-log.ts";
import { forgetSessionActivity, recordSessionActivity } from "./session-activity.ts";
import type { InterventionDelivery } from "./intervention.ts";
import { resolveDelivery } from "./intervention.ts";
import {
  countUserMessages,
  firstUserTextFromBranch,
  generateSessionTitle,
  shouldAutoNameSession,
} from "./session-title.ts";

// ============================================================================
// Constants
// ============================================================================

// Thinking format identifier used by pi's deepseek compat layer (reasoningEffortMap
// maps xhigh→max for this format). Centralized as a constant so a pi-side rename
// only requires editing one location instead of hunting string literals.
// Tracked for upstream removal — see AgentSessionWrapper.applyDeepSeekXhighWorkaround.
const DEEPSEEK_THINKING_FORMAT = "deepseek";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: AgentEvent) => void;

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 正在执行的工具数：长工具静默是合法的，watchdog 不能把它当僵尸。 */
  private runningToolCalls = 0;
  /** 僵尸流后台看门狗：不等下一条 prompt 才自愈。 */
  private stuckWatchdog: ReturnType<typeof setInterval> | null = null;
  /** 上次僵尸流恢复的时间：同一轮里避免反复 abort。 */
  private stuckRecoveredAt = 0;
  private onDestroyCallbacks: Array<() => void> = [];
  private _alive = true;
  private _agentMode: AgentMode = DEFAULT_AGENT_MODE;
  private _toolPreset: ToolPreset = DEFAULT_TOOL_PRESET;
  private _toolPresetBeforePlan: ToolPreset | null = null;
  private _modeRef: AgentModeRef = { current: DEFAULT_AGENT_MODE };
  private _uiBridge: ExtensionUiBridge | null = null;
  /**
   * Extension binding runs after the session is handed back to the caller.
   * `bindExtensions` can block on an extension dialog (`session_start`)
   * launched via ctx.ui.input/select/confirm, and awaiting it inside
   * startRpcSession would deadlock the HTTP request that tells the renderer
   * the session id it needs to render that dialog. Prompts wait on this
   * promise instead.
   */
  private _binding: Promise<void> = Promise.resolve();
  private followUpQueue = new FollowUpQueue(Date.now());
  /** 这一轮会话有没有真的说过话 —— 首轮预热据此让路，绝不和真 prompt 抢通道。 */
  private promptStarted = false;
  private titleGenerationStarted = false;
  private pendingAgentEnd: AgentEvent | null = null;
  /** agent_end 到达的时刻：`settleLostMs` 用它判断「还在正常收尾」还是「settled 丢了」。 */
  private pendingAgentEndAt = 0;
  /**
   * 已发出、还没等到 pi 回显的 user 消息（prompt / steer）。
   * 回显时把 clientMessageId 打回事件里，界面按 id 对账 —— 这是「同一条消息
   * 两个气泡」的根因修复，不再依赖文本规范化或重载时序。
   */
  private pendingUserEchoes: PendingUserEcho[] = [];
  /**
   * 派发出去的排队消息「是否已经等到 user 回显」：按 clientMessageId 记，这一轮的
   * prompt 落定（成功或失败）就删。显式跟踪而不是靠待回显队列是否还在 —— 那条队列
   * 有 10 分钟 TTL，长回合失败时会被清掉，误判成「已落盘」就会丢消息。
   */
  private echoLandingWatches = new Map<string, { landed: boolean }>();
  private queuedDispatchRetries = 0;
  /** 队列兜底重排的定时器（同一时刻只留一个）。 */
  private queuedDispatchTimer: ReturnType<typeof setTimeout> | null = null;
  /** 兜底重排的当前退避间隔（撞上「忙」就翻倍，真派发时复位）。 */
  private queuedDispatchRetryDelayMs = 3_000; // = AgentSessionWrapper.queuedDispatchRetryDelayMs
  /**
   * `agent_end` → `agent_settled` 之间不允许无限期挂起。
   * 正常情况下两个事件前后脚到达；只要 settled 丢失（扩展抛错、压缩卡住、
   * wrapper 中途 abort），`agent_end` 就会被永久扣在 pendingAgentEnd 里：
   * 前端一直忙、工具反馈不刷新、follow-up 队列也永远不 drain。
   * 这里用「事件静默」做兜底：超过阈值仍无任何事件就当作已经 settled。
   */
  private settleWatchdog: ReturnType<typeof setInterval> | null = null;
  private lastAgentEventAt = Date.now();
  /** 本轮 prompt 的发起时刻，和 lastAgentEventAt 一起算「多久没动静」。 */
  private runStartedAt = Date.now();
  /**
   * 静默多久判定为僵尸流。长工具（编译、装依赖）跑着的时候同样没有事件，
   * 所以阈值必须比正常长工具久：宁可晚一点自愈，也不能误杀正在干活的这一轮。
   */
  static stuckSilenceMs = 90_000;
  /** abort 之后最多等这么久，让 SDK 的 isStreaming 复位。 */
  static stuckAbortWaitMs = 5_000;
  /** 最后一次首轮预热的结果（get_state 里上报，便于排查"为什么没预热"）。 */
  private prewarm: PrewarmResult | null = null;
  /** 静默多久判定 settled 丢失。测试里会调小。 */
  static settleSilenceMs = 20_000;
  /**
   * agent_end 已经挂了多久才算「settled 丢了」。
   *
   * 正常收尾是几十毫秒到 settleSilenceMs 的事，这段时间谁都不该抢。但 settled 真丢时，
   * isStreaming 恒为 true、pendingAgentEnd 一直挂着，两个自救路径（recoverStuckStream
   * 与 startStuckWatchdog）都以 pendingAgentEnd 为「正在正常收尾」而让位 ——
   * 一起让位就是永久判 streaming，之后每条 prompt 都被静默排进 follow_up 队列，
   * 人看到的是「发了没反应、做完了没反应」。
   * 阈值取得比 settleSilenceMs 大一个量级：让过正常收尾，只兜住真丢掉的。
   */
  static settleLostMs = 60_000;
  /** 排队消息兜底重排的起始间隔与上限（撞上「忙」就指数退避）。 */
  static queuedDispatchRetryDelayMs = 3_000;
  static maxQueuedDispatchRetryDelayMs = 15_000;
  /**
   * 放弃一轮之后的「迟到事件」窗口截止时间。
   *
   * abort 之后底层流不会立刻静默：它还会吐 `message_update` / `tool_execution_*`，
   * 这些属于已经结束的那一轮。放任投递会把上一轮的半句话追加进新气泡、让工具卡片
   * 重新变成「执行中」。窗口在收到新一轮 agent_start / turn_start 时关闭，最迟
   * `lateEventWindowMs` 后自动过期（事件名不匹配时也不会永久丢弃）。
   */
  private lateEventWindowUntil = 0;
  static lateEventWindowMs = 3_000;

  /** 开窗：被放弃那一轮的残留事件从这里开始不再投递给前端。 */
  private openLateEventWindow(): void {
    this.lateEventWindowUntil = Date.now() + AgentSessionWrapper.lateEventWindowMs;
  }
  private suppressQueuedDispatchOnSettled = false;
  /** abort 在途：流还没真正停下，此时 steer 会进一个马上被 pi 丢掉的队列。 */
  private abortInFlight = false;
  private resourcesChanged = false;
  private reloadingResources = false;
  /** 在途的资源重载；并发调用复用同一个 promise，不再互相拒收。 */
  private reloadPromise: Promise<void> | null = null;
  private pendingCodemode: boolean | undefined;
  /**
   * codemode 呈现模式的可变载体（直接交给 SDK 的 createCodemodeExtension）。
   * SDK 的 `getMode` 是**惰性**读取的（每次构建请求时才调），所以改这里的值
   * 就对下一条消息生效，不用重建会话、也不用写全局 settings.json。
   */
  private codemodeOptions: { mode: CodemodeMode } | null = null;

  readonly inner: AgentSessionLike;

  constructor(inner: AgentSessionLike, options?: { modeRef?: AgentModeRef }) {
    this.inner = inner;
    if (options?.modeRef) {
      this._modeRef = options.modeRef;
      this._agentMode = options.modeRef.current;
    }
  }

  get agentMode(): AgentMode {
    return this._agentMode;
  }

  get toolPreset(): ToolPreset {
    return this._toolPreset;
  }

  /** Emit a synthetic event to SSE subscribers (extension UI, errors). */
  emitEvent(event: AgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        console.error("Error in event listener:", err);
      }
    }
  }

  /** 记一条待回显的发送（没有 clientMessageId 的调用方不受影响）。 */
  private expectUserEcho(command: Record<string, unknown>): void {
    const id = typeof command.clientMessageId === "string" ? command.clientMessageId : "";
    if (!id) return;
    this.pendingUserEchoes = addPendingUserEcho(this.pendingUserEchoes, {
      id,
      message: String(command.message ?? ""),
    });
  }

  /**
   * 给 pi 的 user 消息回显打上界面的 clientMessageId。
   * 认领按「id 队列 + 文本比对」双重约束，宁可漏打也不误打：漏打还有界面侧的
   * 同文本/时间兜底，误打会把别人的气泡换掉。
   */
  private tagUserEcho(event: AgentEvent): AgentEvent {
    if (event.type !== "message_end") return event;
    const message = event.message as { role?: unknown; content?: unknown } | undefined;
    if (!message || message.role !== "user") return event;
    // 正在等回显的派发（还挂着 echoLandingWatches）不吃 TTL：长回合跑到 10 分钟后
    // 回显才来也照样要认领，否则会被误判成「没落盘」而重复入队。
    const alive = new Set(prunePendingUserEchoes(this.pendingUserEchoes).map((echo) => echo.id));
    this.pendingUserEchoes = this.pendingUserEchoes.filter(
      (echo) => alive.has(echo.id) || this.echoLandingWatches.has(echo.id),
    );
    const hit = matchPendingUserEcho(this.pendingUserEchoes, {
      text: userContentText(message.content),
    });
    if (hit.index === -1 || !hit.id) return event;
    this.pendingUserEchoes.splice(hit.index, 1);
    const watch = this.echoLandingWatches.get(hit.id);
    if (watch) watch.landed = true;
    return { ...event, message: { ...message, clientMessageId: hit.id } };
  }

  /**
   * 一条发送始终没等到回显 = 这句话没进会话。
   *
   * pi 的 `steer()` 只是把消息推进它自己的 steering 队列，真正的 user 条目要等
   * **这一轮走到 turn 边界**才落盘回显。abort 会把整队丢掉，卡死的那一轮永远走不到
   * 边界 —— 两种情形下界面都只看得到「投递中…」无限转圈，用户只能反复重发。
   * 宿主是唯一知道「等太久了」的一方，所以由它把结论说出来。
   */
  private reportUndelivered(clientMessageId: string, reason: string): void {
    this.emitEvent({ type: "delivery_state", clientMessageId, state: "lost", reason });
  }

  /** 已经确定没进会话的发送：一次性全告知（abort / 僵尸流强杀时用）。 */
  private declareUndeliveredEchoes(reason: string, before = Number.POSITIVE_INFINITY): void {
    if (!this.pendingUserEchoes.length) return;
    const lost = this.pendingUserEchoes.filter((entry) => entry.sentAt < before);
    if (!lost.length) return;
    const lostIds = new Set(lost.map((entry) => entry.id));
    this.pendingUserEchoes = this.pendingUserEchoes.filter((entry) => !lostIds.has(entry.id));
    for (const entry of lost) this.reportUndelivered(entry.id, reason);
  }

  /**
   * 1s 一拍的兜底：等太久的发送按「忙 / 闲」两档阈值判成未送达。
   * 判据与界面共用（lib/pending-user-echo.ts），两边不会各说各话。
   */
  private sweepUndeliveredEchoes(streaming: boolean): void {
    if (!this.pendingUserEchoes.length) return;
    const running = streaming || Boolean(this.pendingAgentEnd);
    // 还挂着 echoLandingWatches 的派发由 prompt 落定负责收尾，不按等待时长判死：
    // 判死后凭据被清，迟到的回显就认领不上，失败回滚会把已落盘的消息再发一遍。
    const lost = undeliveredEchoes(
      this.pendingUserEchoes.filter((echo) => !this.echoLandingWatches.has(echo.id)),
      { now: Date.now(), running },
    );
    if (!lost.length) return;
    const lostIds = new Set(lost.map((entry) => entry.id));
    this.pendingUserEchoes = this.pendingUserEchoes.filter((entry) => !lostIds.has(entry.id));
    for (const entry of lost) {
      this.reportUndelivered(
        entry.id,
        running
          ? "这一轮一直没接住这条消息（可能已经卡住），可以重发。"
          : "这一轮已经结束，但这条消息没进会话。",
      );
    }
  }

  attachUiBridge(bridge: ExtensionUiBridge): void {
    this._uiBridge = bridge;
  }

  /** Deferred extension binding; resolved before the first prompt is sent. */
  setBinding(promise: Promise<void>): void {
    this._binding = promise;
    // Binding failures are surfaced through the prompt path; without this no-op
    // handler a session that never receives a prompt would leave an unhandled
    // rejection behind.
    void promise.catch(() => {});
  }

  get modeRef(): AgentModeRef {
    return this._modeRef;
  }

  initPolicy(mode: AgentMode, preset: ToolPreset, codemodeEnabled = false): void {
    this._agentMode = mode;
    this._toolPreset = preset;
    this._modeRef.current = mode;
    this._modeRef.toolPreset = preset;
    this._modeRef.codemodeEnabled = codemodeEnabled;
    if (mode === "plan") {
      this._toolPresetBeforePlan = preset;
    }
  }

  applyAgentMode(mode: AgentMode): void {
    if (mode === "plan" && this._agentMode !== "plan") {
      this._toolPresetBeforePlan = this._toolPreset;
    }
    if (mode !== "plan" && this._agentMode === "plan" && this._toolPresetBeforePlan) {
      this._toolPreset = this._toolPresetBeforePlan;
      this._toolPresetBeforePlan = null;
    }
    this._agentMode = mode;
    this._modeRef.current = mode;
    this._modeRef.toolPreset = this._toolPreset;
    const base = canonicalToolOrder(desktopRuntimeTools(mode, this._toolPreset, this._modeRef.codemodeEnabled ?? false, this.inner.getAllTools(), this.inner.getActiveToolNames(), auxToolAvailability()));
    /* 这里是工具集唯一的出口：协作 lane 里的 Director 在这里被去掉写文件能力。
       默认泳道是 solo，所以普通会话不会被动到 —— 见 collab-lane.ts 的默认值说明。 */
    const tools = canonicalToolOrder(selectLaneTools(this.collabLaneMode(), base));
    this.inner.setActiveToolsByName(tools);
  }
  /**
   * 当前会话的泳道。内存里没结论时从黑板恢复；任何异常都退回 solo ——
   * 裁错方向的代价（普通会话失去 edit/write）远大于没裁上。
   *
   * 为什么每轮都读板而不是内存优先：Host 重启后内存是空的，人可能早就在面板上
   * 切进了协作，而内存还躺着一个没人再写的旧状态 —— 结果就是「人说是协作模式，
   * Director 却还拿着 solo 工具集」，于是它自己改文件、自己跑，一次都不派人。
   * 板上的 ref（recordLane 每次切换写一条 mode:<x>），才是唯一真源；读板失败才
   * 退回内存，最后才退 solo。
   */
  collabLaneMode(): "solo" | "collab" {
    try {
      return hydrateLane(this.sessionId, undefined, { refresh: true });
    } catch {
      /* 读板失败不该让整轮工具裁剪挂掉 */
    }
    try {
      return laneFor(this.sessionId).mode;
    } catch {
      return "solo";
    }
  }

  setCodemodeEnabled(enabled: boolean): void {
    if (this.inner.isStreaming || this.pendingAgentEnd) {
      this.pendingCodemode = enabled;
      return;
    }
    this._modeRef.codemodeEnabled = enabled;
    this.applyAgentMode(this._agentMode);
  }
  /**
   * 切换 codemode 呈现模式（on = 工具照常声明；only = 全部经脚本调用）。
   * 与 `setCodemodeEnabled` 不同，这里不需要重算 active tools：声明集不变，
   * 只是下一条请求构建 loadout 时换一种呈现方式。
   */
  setCodemodeMode(mode: CodemodeMode): void {
    if (!this.codemodeOptions || this.codemodeOptions.mode === mode) return;
    this.codemodeOptions.mode = mode;
  }
  get codemodeMode(): CodemodeMode | null {
    return this.codemodeOptions?.mode ?? null;
  }
  /** 由 startRpcSession 把交给 SDK 的同一个对象挂上来（同一个引用，改即生效）。 */
  attachCodemodeOptions(options: { mode: CodemodeMode }): void {
    this.codemodeOptions = options;
  }

  requestResourceReload(): void {
    this.resourcesChanged = true;
  }

  /**
   * 在途 reload 直接复用，不再抛「Session is reloading」。
   *
   * config-watcher 会在改设置 / 装扩展 / 写 bin 时把会话标脏（实测十几分钟能刷
   * 十几次），而 prompt / set_model 都会先走这里。以前并发调用直接抛错：用户正好
   * 在这个窗口里按发送，消息就被宿主原地拒收 —— 界面上就是「消息发出去了，但没有
   * 任何下一步」。现在第二个调用等第一个跑完，谁都不丢。
   */
  private async reloadResources(): Promise<void> {
    if (this.reloadPromise) return this.reloadPromise;
    const reload = this.inner.reload;
    if (!this.resourcesChanged || !reload) return;
    const inFlight = (async () => {
      this.reloadingResources = true;
      this.resourcesChanged = false;
      try {
        await reload.call(this.inner);
        this.applyAgentMode(this._agentMode);
      } catch (error) {
        this.resourcesChanged = true;
        throw error;
      } finally {
        this.reloadingResources = false;
      }
    })();
    this.reloadPromise = inFlight;
    try {
      await inFlight;
    } finally {
      if (this.reloadPromise === inFlight) this.reloadPromise = null;
    }
  }
  setAgentMode(mode: AgentMode): void {
    if (!isAgentMode(mode)) throw new Error(`Invalid agent mode: ${String(mode)}`);
    this.applyAgentMode(mode);
    if (this.inner.sessionManager && typeof this.inner.sessionManager.appendCustomEntry === "function") {
      this.inner.sessionManager.appendCustomEntry("desktop_agent_mode", { mode });
    }
  }

  /** Infer preset from tool name list when client calls set_tools. */
  private inferPresetFromTools(names: string[]): ToolPreset {
    const key = [...names].sort().join(",");
    if (key === "") return "none";
    if (key === [...toolNamesForPreset("default")].sort().join(",")) return "default";
    if (key === [...toolNamesForPreset("full")].sort().join(",")) return "full";
    return "default";
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  isAlive(): boolean {
    return this._alive;
  }

  start(): void {
    /*
     * 会话锁：同一工作区同一时刻只允许一个写者。
     * 抢不到不阻断聊天（读是安全的），但派活那一层会拒绝（见 board-dispatch 的 sessionLockNote）。
     * 锁的判据与接管规则在 agent-host/session-digest.ts。
     */
    try {
      const lockCwd = this.inner?.sessionManager?.getHeader?.()?.cwd;
      if (lockCwd) acquireSessionLock(lockCwd, process.pid, Date.now(), this.sessionId);
    } catch {
      /* 锁不是出话的前置条件。 */
    }
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      this.lastAgentEventAt = Date.now();
      this.resetIdleTimer();
      /* 工具在跑 ≠ 僵死：只要还有工具没回，静默多久都算合法。 */
      if (event.type === "tool_execution_start") this.runningToolCalls += 1;
      else if (event.type === "tool_execution_end") this.runningToolCalls = Math.max(0, this.runningToolCalls - 1);
      else if (event.type === "agent_end") this.runningToolCalls = 0;
      if (this.lateEventWindowUntil > 0) {
        if (startsNewRun(event.type)) {
          // 新一轮真的开始了：窗口的意义到此为止。
          this.lateEventWindowUntil = 0;
        } else if (Date.now() >= this.lateEventWindowUntil) {
          this.lateEventWindowUntil = 0;
        } else if (isLateStreamEvent(event.type)) {
          // 被放弃那一轮的迟到增量：不投递、不进看门狗、不影响队列。
          return;
        }
      }
      // 无进展看门狗：纯观测（同步、O(1)、无 IO），既不改事件也不发消息。
      // 它只在自己的内存状态里记时间戳，绝不触碰 prompt / 对话历史。
      /* 主 Agent 的活动照样进面板：右栏 Director 的工具行、思考与进度都读它。 */
      recordSessionActivity(this.sessionId, event);
      observeAgentEvent(this.sessionId, event);
      /**
       * 协作黑板的兜底镜像：一轮结束就把这轮回答写进板子（见 board-mirror.ts）。
       * 放在这里而不是 UI 侧：chat / follow_up / 子 Agent 只有这一个共同出口，
       * 而且写板是本地追加，不花 token、不多一次模型往返。
       */
      if (event.type === "agent_end") {
        try {
          const mirrorSource = Array.isArray(event.messages)
            ? (event.messages as unknown[])
            : (this.inner.sessionManager.getBranch() as unknown[]);
          mirrorTurnAnswer({
            sessionId: this.sessionId,
            turnStartedAt: this.runStartedAt,
            assistantText: lastAssistantFromBranch(mirrorSource),
          });
        } catch (error) {
          console.error("board mirror failed:", error);
        }
        /**
         * 交付落板：这一轮提交过东西就补一条 artifact（见 delivery-scribe.ts）。
         *
         * 为什么必须在 Host 自动做：gate 的 deliver 条件只数板上记录，模型干完活
         * 只 commit 没写板，gate 就一直红着、人只能自己点「放行」。让谁"记得写"
         * 都是记忆型规则，换会话/换模型就失效 —— 这里用 git 这个不可否认的事实兜住。
         * 与上面的镜像并列：一个记「说了什么」，一个记「交了哪些提交」。
         */
        void (async () => {
          try {
            const scribeCwd = this.inner?.sessionManager?.getHeader?.()?.cwd ?? process.cwd();
            const { scribeTurnDelivery } = await import("./delivery-scribe.ts");
            await scribeTurnDelivery({
              sessionId: this.sessionId,
              turnStartedAt: this.runStartedAt,
              cwd: scribeCwd,
            });
          } catch (error) {
            /* 补漏失败不许影响收尾。 */
            if (process.env.PIFORGE_DEBUG_BOARD === "1") console.error("delivery scribe failed:", error);
          }
        })();
        /**
         * 历史图片占位：图片按像素计价且**每轮都随历史重发**，所以只留最近几轮的真图，
         * 更早的用 context_edit 换成占位符 —— 只在投影时替换，会话文件与界面里的图都不动，
         * 变的只有发给模型的上下文。失败必须吞掉：省钱是优化，不是出话的前置条件。
         */
        {
          const historyManager = this.inner.sessionManager;
          if (historyManager) {
            createImageHistoryPass(historyManager, {
              onError: (error) => console.error("image history trim failed:", error),
            }).pass();
          }
        }
      }
      /**
       * 收尾守卫：带活停手就把活续上。
       *
       * 放在这里而不是看门狗里：看门狗的铁律是「只观测、绝不注入 prompt」，
       * 而这一条确实要发一轮 —— 所以它必须走 dispatch 的 follow-up 通道。
       * 判据与预算都在 turnend-guard 里（心跳由 loop 每 tick 打），这里只负责接通道。
       */
      if (event.type === "agent_end") {
        /* 测试桩可能没有 sessionManager：守卫是补漏，取不到 cwd 就用进程 cwd，绝不抛。 */
        const guardCwd = this.inner?.sessionManager?.getHeader?.()?.cwd ?? process.cwd();
        const guardSessionId = this.sessionId;
        void (async () => {
          try {
            const { maybeGuardTurnEnd } = await import("./turnend-guard.ts");
            /* 子 agent 是进程内状态，没有文件可读：这里把还在跑的那些交给守卫。 */
            let extraLiveWork: string[] = [];
            try {
              const { listSubagents } = await import("./subagents.ts");
              extraLiveWork = listSubagents()
                .filter((view) => view.status === "running" && view.parentSessionId === guardSessionId)
                .map((view) => "subagent:" + view.name);
            } catch {
              /* 拿不到子 agent 列表不影响守卫的文件判据。 */
            }
            await maybeGuardTurnEnd({
              cwd: guardCwd,
              sessionKey: guardSessionId,
              extraLiveWork,
              followUp: async (message: string) => {
                const { sendFollowUp } = await import("../lib/collab/dispatch.ts");
                await sendFollowUp(guardSessionId, message);
              },
            });
          } catch {
            /* 守卫是补漏：它自己失败不许影响收尾。 */
          }
        })();
      }
      // Best-effort LTM observe when an agent loop settles.
      if (event.type === "agent_end") {
        try {
          const source = Array.isArray(event.messages)
            ? (event.messages as unknown[])
            : (this.inner.sessionManager.getBranch() as unknown[]);
          void safeLtmAgentEndObserve({
            sessionId: this.sessionId,
            cwd: this.inner.sessionManager.getHeader()?.cwd ?? process.cwd(),
            userText: lastUserFromBranch(source),
            assistantText: lastAssistantFromBranch(source),
          });
        } catch (err) {
          console.error("ltm agent_end observe wire failed:", err);
        }
      }
      if (event.type === "agent_end") {
        this.pendingAgentEnd = event;
        this.pendingAgentEndAt = Date.now();
        this.startSettleWatchdog();
        return;
      }
      if (event.type === "agent_settled") {
        this.handleAgentSettled();
        return;
      }
      this.emitEvent(this.tagUserEcho(event));
    });
    this.resetIdleTimer();
  }

  /**
   * 后台僵尸流看门狗（1s 一拍，纯本地判断，无 IO）。
   *
   * 以前的 recoverStuckStream 只在**下一条 prompt 到来时**才跑：一旦某轮静默断流，
   * Host 就永久判 streaming，用户发的每条消息都被静默排队，面板表现为"压根没进展"。
   * 这里把同一套保守判据搬进后台：
   *   仍在 streaming + 没有待收尾的 agent_end + 没有在跑的工具 + 静默超过阈值
   * 才 abort 并把状态清干净，让后续 prompt 能落地。
   */
  private startStuckWatchdog(): void {
    if (this.stuckWatchdog) return;
    this.stuckWatchdog = setInterval(() => {
      let streaming = false;
      try {
        streaming = this.inner.isStreaming;
      } catch {
        streaming = false;
      }
      /* 每次心跳都顺手结账「等了太久还没回显」的发送：空闲时也要跑，别只在 streaming 里跑。 */
      this.sweepUndeliveredEchoes(streaming);
      if (!streaming) return;
      /* 让位给 settleWatchdog，但不是无限期 —— settled 丢了时这里也得能救（同 settleLostMs）。 */
      if (this.pendingAgentEnd && Date.now() - this.pendingAgentEndAt < AgentSessionWrapper.settleLostMs) return;
      if (this.runningToolCalls > 0) return;
      /* 刚恢复过就别再打一遍：stub / isStreaming 未复位的场景会变成每秒 abort。 */
      if (Date.now() - this.stuckRecoveredAt < 60_000) return;
      const silentMs = Date.now() - Math.max(this.lastAgentEventAt, this.runStartedAt);
      if (silentMs < AgentSessionWrapper.stuckSilenceMs) return;
      console.warn(
        "[agent-host] stuck stream watchdog; aborting",
        this.sessionId,
        Math.round(silentMs / 1000) + "s silent",
      );
      this.stuckRecoveredAt = Date.now();
      void this.recoverStuckStream()
        .then(() => {
          this.emitAgentError("上一轮超过 " + Math.round(AgentSessionWrapper.stuckSilenceMs / 1000) + "s 无响应，已自动中止；可以直接重发。");
          this.kickQueuedDispatch();
        })
        .catch((error) => {
          this.stopStuckWatchdog();
          this.emitAgentError(
            "上一轮已卡死且宿主无法中止：" + (error instanceof Error ? error.message : String(error)),
          );
        });
    }, 1_000);
    (this.stuckWatchdog as { unref?: () => void }).unref?.();
  }

  private stopStuckWatchdog(): void {
    if (!this.stuckWatchdog) return;
    clearInterval(this.stuckWatchdog);
    this.stuckWatchdog = null;
  }

  private withSession(snapshot: FollowUpQueueSnapshot): FollowUpQueueSnapshot {
    return { ...snapshot, sessionId: this.sessionId };
  }

  private emitFollowUpQueue(snapshot = this.followUpQueue.snapshot()): FollowUpQueueSnapshot {
    const tagged = this.withSession(snapshot);
    this.emitEvent({ type: "follow_up_queue_update", ...tagged });
    return tagged;
  }

  private handleQueuedPromptFailure(
    item: QueuedFollowUp,
    completedEvent: AgentEvent | null,
    error: unknown,
    echoLanded: boolean,
  ): void {
    // completedEvent（上一轮 agent_end）在 dispatchNextFollowUp 里已经发过一次，
    // 这里再发一次会让前端多跑一遍转录重载，把刚回显的排队消息覆盖掉。
    // 已回显（= 已落盘）就不能再放回队列：重试会让会话里多出第二条「你」。
    if (!echoLanded) {
      this.emitFollowUpQueue(this.followUpQueue.restoreFront(item));
      // 派发时登记的待回显凭据要撤：这条没进会话，重试时会重新登记。
      if (item.clientMessageId) {
        this.pendingUserEchoes = this.pendingUserEchoes.filter((echo) => echo.id !== item.clientMessageId);
      }
      // 失败后没人会再唤醒队列（同一轮不会再有 agent_settled），
      // 不重试的话这条消息会永远停在队列里不发出去。
      this.scheduleQueuedDispatchRetry();
    }
    this.emitAgentError(error instanceof Error ? error.message : String(error));
  }

  /**
   * 队列兜底重排。
   *
   * 以前这里只认「失败次数」：撞上「还在跑 / 等 settled」也照样计次，连撞两次就
   * 永久罢手 —— 排队的消息于是无限期停在队列里，界面上就是「发出去了，没有后续」。
   * 现在两种情形分开算：
   *   - 忙（还在跑 / 等收尾）不算失败，只重新排一次队等它空闲（指数退避）；
   *   - 真的派发失败照样按指数退避重试（封顶最大间隔），绝不静默放弃排队消息。
   */
  private scheduleQueuedDispatchRetry(): void {
    if (this.queuedDispatchTimer) return;
    const timer = setTimeout(() => {
      this.queuedDispatchTimer = null;
      if (!this._alive) return;
      if (this.followUpQueue.snapshot().items.length === 0) {
        this.queuedDispatchRetries = 0;
        return;
      }
      let streaming = true;
      try {
        streaming = this.inner.isStreaming;
      } catch {
        streaming = false;
      }
      if (streaming || this.pendingAgentEnd) {
        this.queuedDispatchRetryDelayMs = Math.min(
          AgentSessionWrapper.maxQueuedDispatchRetryDelayMs,
          this.queuedDispatchRetryDelayMs * 2,
        );
        this.scheduleQueuedDispatchRetry();
        return;
      }
      this.queuedDispatchRetries += 1;
      this.queuedDispatchRetryDelayMs = Math.min(
        AgentSessionWrapper.maxQueuedDispatchRetryDelayMs,
        this.queuedDispatchRetryDelayMs * 2,
      );
      this.dispatchNextFollowUp(null);
    }, this.queuedDispatchRetryDelayMs);
    (timer as { unref?: () => void }).unref?.();
    this.queuedDispatchTimer = timer;
  }

  private clearQueuedDispatchRetry(): void {
    if (!this.queuedDispatchTimer) return;
    clearTimeout(this.queuedDispatchTimer);
    this.queuedDispatchTimer = null;
  }

  /**
   * 队列里有消息、宿主却可能已经空闲：立刻派发，或者挂上兜底重排。
   * abort 把流停掉后不一定还有 agent_settled 可等，不主动踢一脚就成了死队列。
   */
  private kickQueuedDispatch(): void {
    if (this.followUpQueue.snapshot().items.length === 0) return;
    let streaming = false;
    try {
      streaming = this.inner.isStreaming;
    } catch {
      streaming = false;
    }
    if (streaming || this.pendingAgentEnd) {
      this.scheduleQueuedDispatchRetry();
      return;
    }
    this.dispatchNextFollowUp(null);
  }

  /**
   * 宿主判忙时把这句话排进 follow-up 队列。
   *
   * 这是「发送通路只有一条」的另一半：前端一律发 `prompt`，忙不忙由宿主判断，
   * 忙就排到队尾，并把队列快照原样带回响应里 —— 界面据此撤掉那条乐观气泡，
   * 改由队列条显示，天然不会出现「同一句话两条」。
   */
  private enqueueWhileBusy(
    command: Record<string, unknown>,
  ): { queued: true; followUpQueue: FollowUpQueueSnapshot } {
    const images = command.images as
      | Array<{ type: "image"; data: string; mimeType: string }>
      | undefined;
    const clientMessageId =
      typeof command.clientMessageId === "string" ? command.clientMessageId : undefined;
    this.followUpQueue.enqueue({
      id: randomUUID(),
      message: command.message as string,
      images: images?.length ? images : undefined,
      createdAt: Date.now(),
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    // 用户既然又发了一条，就说明这一轮之后还要继续：abort 留下的
    // 「settled 时别派发」标记必须清掉，否则这条永远等不到派发。
    this.suppressQueuedDispatchOnSettled = false;
    this.queuedDispatchRetries = 0;
    this.queuedDispatchRetryDelayMs = AgentSessionWrapper.queuedDispatchRetryDelayMs;
    const snapshot = this.emitFollowUpQueue();
    // 排进来的消息不能只等下一次 agent_settled：流可能已被 abort 停掉、再也不会
    // 有 settled，兜底重排保证它迟早会被派发，不会被默默吞在队列里。
    this.scheduleQueuedDispatchRetry();
    return { queued: true, followUpQueue: snapshot };
  }

  /**
   * 告诉前端「这条排队消息真的发出去了」，前端据此立刻补「你」的占位气泡。
   * 删除队列项 / 派发失败回滚都不发这个事件，界面不会误显示。
   */
  private emitFollowUpDispatched(item: QueuedFollowUp): void {
    this.emitEvent({
      type: "follow_up_dispatched",
      id: item.id,
      message: item.message,
      createdAt: item.createdAt,
      ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
    });
  }

  private dispatchNextFollowUp(completedEvent: AgentEvent | null): FollowUpQueueSnapshot {
    // 真的派发了：兜底重排的定时器必须收掉，否则它稍后再跑一遍会重复开轮。
    this.clearQueuedDispatchRetry();
    const claimed = this.followUpQueue.shift();
    // 上一轮的 agent_end 必须先进前端，再开下一轮。
    // 以前只在「队列为空」时才 emit，于是一旦队列非空，agent_end 就永久丢失：
    // UI 一直停在 agentRunning，排队的消息看起来「发不出去」。
    if (completedEvent) this.emitEvent(completedEvent);
    if (!claimed) return this.withSession(this.followUpQueue.snapshot());

    const snapshot = this.emitFollowUpQueue(claimed.snapshot);
    const { item } = claimed;
    // 队列里的发送也带着界面的 clientMessageId：派发的这一刻才登记「等回显」，
    // 回显回来才能认领同一句发送（早登记会跟「还没派发」混淆）。
    const watch = item.clientMessageId ? { landed: false } : null;
    if (item.clientMessageId && watch) {
      this.expectUserEcho({ clientMessageId: item.clientMessageId, message: item.message });
      this.echoLandingWatches.set(item.clientMessageId, watch);
    }
    const settleWatch = () => {
      if (item.clientMessageId) this.echoLandingWatches.delete(item.clientMessageId);
    };
    this.emitFollowUpDispatched(item);
    this.runStartedAt = Date.now();
    try {
      const run = () => this.inner.prompt(item.message, item.images?.length ? { images: item.images } : undefined);
      const prompt = this.resourcesChanged ? this.reloadResources().then(run) : run();
      void prompt.then(
        () => {
          this.queuedDispatchRetries = 0;
          this.queuedDispatchRetryDelayMs = AgentSessionWrapper.queuedDispatchRetryDelayMs;
          settleWatch();
        },
        (error) => {
          const landed = watch?.landed ?? false;
          settleWatch();
          this.handleQueuedPromptFailure(item, completedEvent, error, landed);
        },
      );
    } catch (error) {
      const landed = watch?.landed ?? false;
      settleWatch();
      this.handleQueuedPromptFailure(item, completedEvent, error, landed);
    }
    return snapshot;
  }

  /**
   * 僵尸流自愈。
   *
   * pi 的 `isStreaming` 只在自己 runWithLifecycle 的 finally 里复位。一旦模型连接
   * 静默断掉（fetch 永不 settle，也不抛错），这一位会永久停在 true —— 之后每条
   * prompt 都被上面的 backstop 当成「Session is streaming」拒收，用户只能重启应用。
   *
   * 判据刻意保守：必须「没有待收尾的 agent_end」且「静默超过 stuckSilenceMs」
   * 才算僵尸，否则一律当真在跑（长工具静默是合法的）。
   *
   * @returns true 表示现在可以发新的 prompt（本来空闲，或已把僵尸流掐掉）。
   */
  private async recoverStuckStream(): Promise<boolean> {
    let streaming = false;
    try {
      streaming = this.inner.isStreaming;
    } catch {
      return true;
    }
    if (!streaming) return true;
    /* 还在等 agent_settled：正常收尾别抢；挂得太久就是 settled 丢了（见 settleLostMs）。 */
    if (this.pendingAgentEnd && Date.now() - this.pendingAgentEndAt < AgentSessionWrapper.settleLostMs) {
      return false;
    }
    const silentMs = Date.now() - Math.max(this.lastAgentEventAt, this.runStartedAt);
    if (silentMs < AgentSessionWrapper.stuckSilenceMs) return false;

    console.warn("[agent-host] stuck stream detected; aborting", this.sessionId, `silent ${Math.round(silentMs / 1000)}s`);
    const abortStartedAt = Date.now();
    await this.abortInnerBounded(AgentSessionWrapper.stuckAbortWaitMs);
    // 同理：强杀这一轮等于把它的 steering 队列清空，等不到回显的都别再挂在「投递中」。
    // 只判死 aborted 之前登记的发送：abort 期间用户新发的那条不能被一起误杀。
    this.declareUndeliveredEchoes("上一轮卡死被强制中止，这条消息没进会话。", abortStartedAt);
    endWatchSession(this.sessionId);
    this.openLateEventWindow();
    if (await this.waitForStreamingStop(AgentSessionWrapper.stuckAbortWaitMs)) {
      console.warn("[agent-host] stuck stream recovered", this.sessionId);
      return true;
    }
    // abort 都掐不停：这轮是真死在里面了。抛出去让前端给用户一个明确动作，
    // 而不是让每条消息都无声地撞同一堵墙。
    throw new Error("SESSION_STUCK: 上一轮回复已卡死，宿主强制结束失败，请重启应用。");
  }

  /** 轮询等待 isStreaming 变 false；超时返回 false。 */
  private async waitForStreamingStop(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (!this.inner.isStreaming) return true;
      } catch {
        return true;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** 启动/复用一个 1s 轮询：静默太久就把 pendingAgentEnd 当作已 settled 收尾。 */
  private startSettleWatchdog(): void {
    this.lastAgentEventAt = Date.now();
    if (this.settleWatchdog) return;
    this.settleWatchdog = setInterval(() => {
      if (!this.pendingAgentEnd) {
        this.stopSettleWatchdog();
        return;
      }
      let streaming = true;
      try {
        streaming = this.inner.isStreaming;
      } catch {
        streaming = false;
      }
      // 还在跑就别抢跑：只是 settled 迟到，不是丢了。
      if (streaming) return;
      if (Date.now() - this.lastAgentEventAt < AgentSessionWrapper.settleSilenceMs) return;
      console.warn("[agent-host] agent_settled missing; settling after silence", this.sessionId);
      this.handleAgentSettled();
    }, 1000);
    // 别让兜底轮询把进程钉死（打包后 Node 环境下存在 unref）。
    (this.settleWatchdog as { unref?: () => void }).unref?.();
  }

  private stopSettleWatchdog(): void {
    if (!this.settleWatchdog) return;
    clearInterval(this.settleWatchdog);
    this.settleWatchdog = null;
  }

  private handleAgentSettled(): void {
    this.stopSettleWatchdog();
    this.pendingAgentEndAt = 0;
    if (this.pendingCodemode !== undefined) {
      this._modeRef.codemodeEnabled = this.pendingCodemode;
      this.pendingCodemode = undefined;
      this.applyAgentMode(this._agentMode);
    }
    const completedEvent = this.pendingAgentEnd;
    this.pendingAgentEnd = null;

    // First settled turn = the natural moment to name an untitled session.
    // Fire-and-forget: a title must never delay transcript delivery.
    void this.maybeGenerateSessionTitle();

    if (this.suppressQueuedDispatchOnSettled) {
      this.suppressQueuedDispatchOnSettled = false;
      if (completedEvent) this.emitEvent(completedEvent);
      // 「自己 abort 的那一轮收尾时不抢跑」仍然成立，但队列不能因此搁浅：
      // 还有排队消息就交给兜底重排，等这一轮彻底安静下来再派发。
      if (this.followUpQueue.snapshot().items.length > 0) this.scheduleQueuedDispatchRetry();
      return;
    }

    if (!completedEvent) {
      // 迟到 / 重复的 agent_settled（这一轮并没有结束证据）只把状态收干净，
      // 绝不再去派发下一条排队消息：那会让两条用户消息在同一瞬间落库，
      // 界面上并排出现两条同一秒的气泡，看起来像「只发了一条却冒出两条」。
      // 队列不会饿死：下一次真正的 settled 会派发，兜底重试也会兜住。
      if (this.followUpQueue.snapshot().items.length > 0) this.scheduleQueuedDispatchRetry();
      return;
    }
    this.dispatchNextFollowUp(completedEvent);
  }

  /**
   * Auto-title: after the first turn of an unnamed session, ask the active
   * model for a ≤15 character title and persist it with pi's own
   * `setSessionName` (a normal `session_info` entry). Failures are silent —
   * a missing title must never surface as an agent error.
   */
  private async maybeGenerateSessionTitle(firstUserTextOverride?: string): Promise<void> {
    if (this.titleGenerationStarted) return;
    this.titleGenerationStarted = true;
    try {
      if (this.inner.sessionName) return;
      let firstUserText = firstUserTextOverride?.trim() ?? "";
      if (!firstUserText) {
        const branch = this.inner.sessionManager.getBranch() as unknown[];
        // Only the first user turn names a session; later turns must not
        // rewrite a title the user may have edited by hand.
        if (!shouldAutoNameSession(this.inner.sessionName, countUserMessages(branch))) return;
        firstUserText = firstUserTextFromBranch(branch);
      }
      if (!firstUserText) return;
      const title = await generateSessionTitle(
        {
          model: this.inner.model as never,
          modelRuntime: this.inner.modelRuntime as never,
        },
        firstUserText,
      );
      if (!title || this.inner.sessionName) return;
      this.inner.setSessionName?.(title);
    } catch (error) {
      console.error("Auto session title failed:", error);
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.destroy().catch((err) => console.error("Error during idle destroy:", err));
    }, 10 * 60 * 1000);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.push(listener);
    // A dialog may already be waiting: extensions can open one during
    // session_start, i.e. before the renderer has attached its SSE stream
    // (first message of a new session). Replay it instead of hanging.
    for (const request of this._uiBridge?.pendingRequests() ?? []) {
      try {
        listener(request);
      } catch (err) {
        console.error("Error replaying pending extension UI request:", err);
      }
    }
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i !== -1) this.listeners.splice(i, 1);
    };
  }

  /**
   * Emit an agent_error event to all listeners (SSE subscribers).
   * Used to surface pi-side prompt/steer/followUp failures to the client,
   * so the UI can reset agentRunning/agentPhase instead of hanging waiting
   * for an agent_end that will never come.
   *
   * Each listener is invoked inside try/catch so one throwing listener
   * does not prevent the others from receiving the event.
   *
   * NOTE: the message is currently passed through as-is. A sanitization
   * step (stripping paths / credentials) can be added later.
   */
  private emitAgentError(message: string): void {
    this.emitEvent({ type: "agent_error", errorMessage: message });
  }

  /**
   * Surface a background failure (e.g. a prompt dispatched after the HTTP
   * response was already sent) to every SSE subscriber.
   */
  reportError(message: string): void {
    this.emitAgentError(message);
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallbacks.push(cb);
  }

  /**
   * Signal that this wrapper is still in use (e.g., SSE heartbeat).
   * Resets the idle timer without emitting any events.
   * No-op if the wrapper is already destroyed.
   */
  keepAlive(): void {
    if (!this._alive) return;
    this.resetIdleTimer();
  }

  /**
   * 人工介入：把一段指令注入正在跑的这一轮（steer）、排到队首（queue）
   * 或直接开新一轮（prompt）。
   *
   * 三条都是**既有通路**：这里不新增任何模型调用入口，也不拼 system prompt。
   * 指令内容由调用方（`agent.intervene`）用纯函数生成，本方法只负责投递。
   */
  /**
   * 打断当前正在跑的工具（只给「强制跳过 + 工具已跑过阈值」用）。
   *
   * bash 会被 abort；不可中断的工具静默失败，不影响后续 steer 投递。
   */
  abortCurrentTool(): void {
    if (!this._alive) return;
    try {
      this.inner.abortBash?.();
    } catch (error) {
      this.emitAgentError(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * 触发底层 abort，但最多等 timeoutMs。
   *
   * pi 的 abort() 会 await waitForIdle()：底层工具/连接不响应取消时它永不 resolve，
   * 直接 await 会把 abort 命令和下一轮 prompt 一起卡到客户端超时。先 abortBash 杀
   * 长命令，再给 abort 设上限；真没停下由调用方的 waitForStreamingStop 判定。
   */
  private async abortInnerBounded(timeoutMs: number): Promise<void> {
    this.abortCurrentTool();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.inner.abort().catch((error) => {
          console.error("[agent-host] inner abort failed:", error);
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async deliverIntervention(message: string): Promise<{ delivered: InterventionDelivery }> {
    if (!this._alive) throw new Error("Session is not running");
    let streaming = false;
    try {
      streaming = this.inner.isStreaming;
    } catch {
      streaming = false;
    }
    const queued = this.followUpQueue.snapshot().items.length;
    const delivery = resolveDelivery({ streaming, queued });

    if (delivery === "steer") {
      try {
        await this._binding.catch(() => undefined);
        // steer = 最高优先级：直接进入当前循环的下一步，立刻唤醒卡住的 Agent。
        await this.inner.steer(message);
        return { delivered: "steer" };
      } catch (error) {
        // steer 失败（循环刚好结束等）→ 退成排队，绝不丢掉用户手动发的指令。
        this.emitAgentError(error instanceof Error ? error.message : String(error));
      }
    }

    if (delivery === "queue" || delivery === "steer") {
      // steer 失败后也走这里：插到队首，保持“最高优先级”语义。
      const snapshot = this.followUpQueue.prepend({
        id: randomUUID(),
        message,
        createdAt: Date.now(),
      });
      this.emitFollowUpQueue(snapshot);
      if (!this.pendingAgentEnd) {
        let stillStreaming = false;
        try {
          stillStreaming = this.inner.isStreaming;
        } catch {
          stillStreaming = false;
        }
        if (!stillStreaming) this.dispatchNextFollowUp(null);
      }
      return { delivered: "queue" };
    }

    await this._binding.catch(() => undefined);
    if (this.resourcesChanged) await this.reloadResources();
    // 新一轮 prompt：与正常发送完全同一条路径。
    void this.inner
      .prompt(message)
      .catch((error) => this.emitAgentError(error instanceof Error ? error.message : String(error)));
    return { delivered: "prompt" };
  }

  /**
   * Build the current state snapshot. Shared by `send({ type: "get_state" })`
   * (which resets the idle timer, since the caller is actively driving the
   * session) and `peekState()` (which does not, since the caller is only
   * observing).
   */
  /**
   * Sum reasoning/thinking tokens across all session entries, mirroring the
   * SDK's `getSessionStats()` traversal (usage entries, compaction/branch
   * summaries, and assistant/toolResult message usage all carry `reasoning`).
   * `reasoning` is a subset of `output`, so it is reported separately and
   * never added to `total`.
   */
  private sumReasoningTokens(): number {
    const sessionManager = this.inner.sessionManager as
      | { getEntries?: () => SessionEntry[] }
      | undefined;
    const entries = sessionManager?.getEntries?.() ?? [];
    let reasoning = 0;
    const add = (usage: { reasoning?: number } | undefined) => {
      if (usage && typeof usage.reasoning === "number") reasoning += usage.reasoning;
    };
    for (const entry of entries) {
      if (entry.type === "usage") {
        add(entry.usage);
      } else if (entry.type === "branch_summary" || entry.type === "compaction") {
        add(entry.usage);
      }
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "assistant" || message.role === "toolResult") {
        add(message.usage);
      }
    }
    return reasoning;
  }

  /** 预热是否还值得跑：已经有真人 prompt 开头了就不再补一次模型往返。 */
  get warmStillWanted(): boolean {
    return !this.promptStarted;
  }

  /** 记录首轮预热结果（恢复会话的预热在 binding 里完成）。 */
  recordPrewarm(result: PrewarmResult): void {
    this.prewarm = result;
  }

  private buildStateSnapshot(): Record<string, unknown> {
    const model = this.inner.model;
    const contextUsage = this.inner.getContextUsage();
    // 预算挂在已有的 state 上：前端拿 get_state 就能知道离硬顶多远，
    // 不需要新路由、也不改命名管道协议。
    const contextBudget = describeContextBudget({
      tokens: contextUsage?.tokens ?? null,
      contextWindow: contextUsage?.contextWindow ?? 0,
    });
    const sessionStats = this.inner.getSessionStats?.();
    /* 分桶币种不能丢：只给裸 cost，前端会把它当 USD 再乘一次汇率（DeepSeek 金额贵 ~7 倍）。 */
    const ledger = readSessionUsage(this.inner.sessionId, this.inner.sessionFile ?? "");
    const fallbackCurrency = resolveModelCostCurrency(model?.provider, model?.id, undefined);
    const costUsd = ledger ? ledger.costUsd : fallbackCurrency === "USD" ? sessionStats?.cost ?? 0 : 0;
    const costCny = ledger ? ledger.costCny : fallbackCurrency === "CNY" ? sessionStats?.cost ?? 0 : 0;
    const reasoningTokens = this.sumReasoningTokens();
    const followUpQueue = this.withSession(this.followUpQueue.snapshot());
    return {
      sessionId: this.inner.sessionId,
      sessionFile: this.inner.sessionFile ?? "",
      isStreaming: this.inner.isStreaming,
      isCompacting: this.inner.isCompacting,
      autoCompactionEnabled: this.inner.autoCompactionEnabled,
      autoRetryEnabled: this.inner.autoRetryEnabled,
      model: model ? { id: model.id, provider: model.provider } : undefined,
      messageCount: 0,
      pendingMessageCount: followUpQueue.items.length,
      followUpQueue,
      contextUsage: contextUsage
        ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
        : null,
      contextBudget,
      // 前缀棘轮审计：除按需域首次激活外，相邻两轮前缀必须字节一致。
      prefixAudit: this._modeRef.prefixAudit ?? {
        turns: 0,
        stableTurns: 0,
        expectedChanges: 0,
        unexpectedChanges: 0,
      },
      // 缓存保活的真实状态（模式 + warmer 状态 + 预热结果），设置页据此显示。
      cacheWarming: {
        ...describeCacheWarming(
          this.inner as unknown as Parameters<typeof describeCacheWarming>[0],
          (this.inner.settingsManager?.getSettings?.() as { cacheWarming?: unknown } | undefined)
            ?.cacheWarming
        ),
        ...(this.prewarm ? { prewarm: this.prewarm } : {}),
      },
      sessionStats: sessionStats
        ? {
            tokens: {
              ...sessionStats.tokens,
              ...(reasoningTokens > 0 ? { reasoning: reasoningTokens } : {}),
            },
            cost: sessionStats.cost,
            costUsd,
            costCny,
            cacheHitRate:
              sessionStats.tokens.input + sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite > 0
                ? (sessionStats.tokens.cacheRead /
                    (sessionStats.tokens.input + sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite)) *
                  100
                : null,
          }
        : null,
      systemPrompt: this._toolPreset === "none" && this._agentMode !== "plan" ? "" : this.inner.agent.state?.systemPrompt ?? "",
      thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
      agentMode: this._agentMode,
      toolPreset: this._toolPreset,
      pendingUiRequestCount: this._uiBridge?.pendingCount ?? 0,
    };
  }

  /**
   * Read-only state snapshot. Returns the same payload as
   * `send({ type: "get_state" })` but does NOT reset the idle timer.
   *
   * Use this from observation endpoints (e.g.
   * `GET /api/sessions/[id]?includeState=1`) so that polling clients —
   * sidebar refreshes, stats panels — don't accidentally keep idle sessions
   * alive forever and prevent the 10-minute idle reclamation. Callers that
   * are intentionally driving the session should still use
   * `send({ type: "get_state" })`.
   */
  peekState(): Record<string, unknown> {
    return this.buildStateSnapshot();
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    this.resetIdleTimer();
    const type = command.type as string;

    switch (type) {
      case "prompt": {
        // 档位随每条 prompt 刷新：复杂档由 tool-guard 在 before_agent_start 读取。
        setActiveLoopTier(this.sessionId, command.tier === "complex" ? "complex" : "default");
        // Server-side backstop: the UI disables the send button while
        // streaming, but a racing / double-fired prompt (double-click, retry
        // after a dropped agent_end) must not start a second agent loop in
        // parallel with the in-flight one. Reject deterministically here
        // instead of relying on pi's internal isStreaming handling.
        // 只挡「真在跑的一轮」。资源重载不再拒收：上面那次 reloadResources() 会等
        // 已经在跑的那次结束再发，用户在这个窗口里按发送不该丢消息。
        //
        // 忙的时候不再拒收：前端不再猜「宿主忙不忙」，这句话交给宿主排进队列。
        // 以前这里直接 throw，前端于是自己另走一条 follow_up 通路 —— 同一句话
        // 一会儿是转录气泡、一会儿是队列条，两条通路还可能各排一份。
        if (!(await this.recoverStuckStream())) {
          return this.enqueueWhileBusy(command);
        }
        if (this.resourcesChanged) await this.reloadResources();
        try {
          await this._binding;
        } catch (error) {
          this.emitAgentError(error instanceof Error ? error.message : String(error));
          return null;
        }
        this.suppressQueuedDispatchOnSettled = false;
        this.promptStarted = true;
        this.expectUserEcho(command);
        // Name the session from its first message while the turn runs, so the
        // `session_info_changed` event lands on an open SSE stream.
        void this.maybeGenerateSessionTitle(command.message as string);
        this.runStartedAt = Date.now();
        this.startStuckWatchdog();
        /**
         * 人这句话也写进协作黑板（见 board-task.ts）。
         *
         * 右栏任务流的 tasks 与左栏流水都从黑板派生，而黑板过去只有 agent_end 的
         * 回答镜像 —— 人在聊天里派的活一条都不在板上，两栏于是永远对不上。
         * 写板是本地追加，0 token，也不多一次往返；失败只吞掉，不挡这次发送。
         */
        try {
          mirrorUserPrompt({ sessionId: this.sessionId, text: command.message as string });
        } catch (error) {
          console.error("board user mirror failed:", error);
        }
        // Fire and forget — events come via subscribe
        const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        this.inner.prompt(command.message as string, promptImages?.length ? { images: promptImages } : undefined)
          .catch((err) => {
            console.error("pi prompt failed:", err);
            this.emitAgentError(err instanceof Error ? err.message : String(err));
          });
        return null;
      }

      /**
       * 控制面入口（数据面之外的第二种动作）。
       *
       * 为什么单独一条命令而不是让调用方发文本：`请中断` 这种句子到了模型那里会被**当话题
       * 推理**，而不是执行（决策与判据见 lib/collab/control-plane.ts）。interrupt 走真 abort；
       * restart 明确拒绝 —— 它要销毁并重建会话，一条命令办不到，假装成功比拒绝更糟。
       */
      case "control_worker": {
        const action = command.action === "restart" ? "restart" : "interrupt";
        const { controlWorker } = await import("../lib/collab/control-plane.ts");
        return controlWorker(action, {
          post: async (payload) => {
            if (payload.type === "abort") {
              await this.abortInnerBounded(AgentSessionWrapper.stuckAbortWaitMs);
              endWatchSession(this.sessionId);
            }
          },
        });
      }

      case "abort":
        this.suppressQueuedDispatchOnSettled = true;
        this.abortInFlight = true;
        try {
          // 只判死点「停止」之前登记的发送；abort 在途时用户新发的那条不能被一起误杀。
          const abortStartedAt = Date.now();
          await this.abortInnerBounded(AgentSessionWrapper.stuckAbortWaitMs);
          // abort 会把 pi 的 steering 队列整队丢掉：这些消息不会再有任何回显。
          this.declareUndeliveredEchoes("这一轮已停止，这条消息没进会话。", abortStartedAt);
          // abort 在途时用户可能已经发了新一轮并真的跑起来了：别拿旧 abort 的
          // 收尾（迟到窗口 / 看门狗收尾）去吞掉新一轮的事件。
          if (this.runStartedAt <= abortStartedAt) {
            endWatchSession(this.sessionId);
            this.openLateEventWindow();
          }
          // abort 完成时流已停、也不一定还会有 agent_settled：队列里的新消息立刻派发。
          this.kickQueuedDispatch();
          return null;
        } catch (error) {
          this.suppressQueuedDispatchOnSettled = false;
          throw error;
        } finally {
          this.abortInFlight = false;
        }

      case "get_state": {
        return this.buildStateSnapshot();
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        // 自定义 Provider 保存后只把会话标记成「待重载」（懒加载，真重载发生在
        // 下一条 prompt）。而模型下拉来自 /api/models —— 那里每次请求都新建
        // runtime，所以新模型立刻可见。不在切换前重载，getModel 就会在旧快照里
        // 查不到，选择器表现为「点了没反应」。
        await this._binding.catch(() => undefined);
        if (this.resourcesChanged) await this.reloadResources();
        const model = this.inner.modelRuntime.getModel(provider, modelId);
        if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
        await this.inner.setModel(model);
        return { id: model.id, provider: model.provider };
      }

      case "fork": {
        // Refuse to fork while the session is actively streaming: the branch
        // copy below reads the .jsonl up to the fork point, which is unsafe
        // mid-write (a half-appended line), and the trailing this.destroy()
        // would abort the running loop mid-turn. The UI disables fork while
        // streaming; this is the deterministic server-side backstop.
        if (this.inner.isStreaming) throw new Error("Session is streaming");
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;

        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

        // Guard: refuse to fork if the underlying session file has been deleted
        // (e.g., a concurrent DELETE racing with this fork — see Task D4).
        // isPersisted() reflects in-memory state and may still return true while
        // the file is already gone; without this check, SessionManager.open()
        // below would throw, or — worse — createBranchedSession would produce a
        // new .jsonl whose parentSession references a dead path. existsSync is a
        // synchronous stat; acceptable here because fork is already an async,
        // user-initiated, infrequent operation.
        if (!existsSync(currentSessionFile)) return { cancelled: true };

        const entry = sessionManager.getEntry(entryId);
        if (!entry) throw new Error("Invalid entry ID for forking");

        const sessionDir = sessionManager.getSessionDir();
        let newSessionFile: string;

        if (!entry.parentId) {
          // Fork before the first message: create an empty session linked to this one
          const newManager = SessionManager.create(sessionManager.getCwd(), sessionDir);
          newManager.newSession({ parentSession: currentSessionFile });
          newSessionFile = newManager.getSessionFile() as string;
        } else {
          // Fork after some history: copy path up to (but not including) the fork point
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
          const forkedPath = sourceManager.createBranchedSession(entry.parentId);
          if (!forkedPath) throw new Error("Failed to create forked session");
          newSessionFile = forkedPath;
        }

        const newSessionId = SessionManager.open(newSessionFile, sessionDir).getSessionId();

        // Pre-register the new wrapper BEFORE destroying the old.
        // Contract: by the time send() returns, newSessionId is in the registry.
        // If startRpcSession throws, do NOT destroy — old wrapper stays usable under the old id.
        // The orphaned new .jsonl file is cleaned up in the catch below (its name is a unique
        // <timestamp>_<uuid>.jsonl, so it would never be overwritten by future forks).
        const newCwd = sessionManager.getHeader()?.cwd ?? process.cwd();
        try {
          await startRpcSession(newSessionId, newSessionFile, newCwd);
        } catch (err) {
          // startRpcSession failed: clean up the orphan .jsonl file (it uses a unique
          // <timestamp>_<uuid>.jsonl name, so it would never be overwritten by future forks).
          await unlink(newSessionFile).catch(() => { /* best-effort: file may not exist */ });
          throw err;
        }

        await this.destroy();
        return { cancelled: false, newSessionId };
      }

      case "navigate_tree": {
        const result = await this.inner.navigateTree(command.targetId as string, {});
        return { cancelled: result.cancelled };
      }

      case "set_thinking_level": {
        const level = command.level as string;
        this.inner.setThinkingLevel(level);
        // setThinkingLevel clamps xhigh→high for models where supportsXhigh()===false.
        // For deepseek compat models, force xhigh back so the compat layer works.
        // See applyDeepSeekXhighWorkaround for details and upstream tracking.
        this.applyDeepSeekXhighWorkaround(level);
        return null;
      }

      case "compact": {
        // Refuse to compact while streaming: the pre-check reads
        // sessionManager.getBranch() (possibly mid-write) and pi's compact()
        // aborts the running loop as a side effect. The UI hides the compact
        // button while streaming; this is the server-side backstop.
        if (this.inner.isStreaming) throw new Error("Session is streaming");
        // pi's compact() does not guard against empty messagesToSummarize — pre-check with
        // the same gate pi uses internally instead of generating a useless empty summary.
        const { DEFAULT_COMPACTION_SETTINGS } = await import("./sdk-adapter.ts");
        const pathEntries = this.inner.sessionManager.getBranch();
        const settings = {
          ...DEFAULT_COMPACTION_SETTINGS,
          ...this.inner.settingsManager.getCompactionSettings(this.inner.model ?? undefined),
        };
        // 能不能压由 pi 的投影口径决定；不能压时回原因码（`{ skipped: true }`），
        // 不再抛 pi 的英文原文当失败——刚自动压缩过的会话点压缩就是这个场景。
        const skipReason = compactSkipReason(pathEntries, settings);
        if (skipReason) return { skipped: true, reason: skipReason };
        // Best-effort LTM observe of branch text before compaction rewrites context.
        void safeLtmPreCompactObserve({
          sessionId: this.sessionId,
          cwd: this.inner.sessionManager.getHeader()?.cwd ?? process.cwd(),
          messagesText: branchEntriesToMessagesText(pathEntries as never),
        });
        try {
          return await this.inner.compact(
            (command.customInstructions as string | undefined) ?? compactionSummaryInstructions(),
          );
        } catch (err) {
          // 预检和这次调用之间分支可能被上一轮的 agent_settled 加了压缩条目。
          const reason = compactSkipReasonFromError(err instanceof Error ? err.message : String(err));
          if (reason) return { skipped: true, reason };
          throw err;
        }
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "reload_resources": {
        if (this.inner.isStreaming) throw new Error("Session is streaming");
        this.requestResourceReload();
        await this.reloadResources();
        return null;
      }

      case "steer": {
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        this.expectUserEcho(command);
        try {
          await this.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined);
        } catch (err) {
          console.error("pi steer failed:", err);
          this.emitAgentError(err instanceof Error ? err.message : String(err));
          throw err;
        }
        return null;
      }

      case "follow_up": {
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        const snapshot = this.followUpQueue.enqueue({
          id: randomUUID(),
          message: command.message as string,
          images: followImages?.length ? followImages : undefined,
          createdAt: Date.now(),
          ...(typeof command.clientMessageId === "string"
            ? { clientMessageId: command.clientMessageId }
            : {}),
        });
        // 用户既然又排了一条，就说明这一轮之后还要继续：abort 留下的
        // 「settled 时别派发」标记必须清掉，否则这条永远等不到派发。
        this.suppressQueuedDispatchOnSettled = false;
        this.queuedDispatchRetries = 0;
        this.queuedDispatchRetryDelayMs = AgentSessionWrapper.queuedDispatchRetryDelayMs;
        this.emitFollowUpQueue(snapshot);

        // The renderer can still think a run is active while its final SSE
        // events are in transit. If the wrapper is already fully idle, there
        // will be no future agent_settled event to drain this item, so dispatch
        // it immediately. pendingAgentEnd means agent_settled is still due and
        // remains the single ordering boundary for that run.
        if (!this.inner.isStreaming && !this.pendingAgentEnd) {
          return this.dispatchNextFollowUp(null);
        }
        return this.withSession(snapshot);
      }

      case "reorder_follow_ups": {
        const snapshot = this.followUpQueue.reorder(
          command.orderedIds as string[],
          command.expectedRevision as number,
        );
        return this.emitFollowUpQueue(snapshot);
      }

      case "remove_follow_up": {
        const snapshot = this.followUpQueue.remove(
          command.id as string,
          command.expectedRevision as number,
        );
        return this.emitFollowUpQueue(snapshot);
      }

      case "update_follow_up": {
        // 就地改内容：位置/附件/顺序都保留，避免「删了重排」把图片弄丢。
        const snapshot = this.followUpQueue.update(
          command.id as string,
          command.message as string,
          command.expectedRevision as number,
        );
        return this.emitFollowUpQueue(snapshot);
      }

      /**
       * 排队消息「立即发送」：不等前面几条，也不等这一轮自然收尾。
       * 流式中 → steer（最高优先级，图片一起带上）；已经空闲 → 直接开新一轮。
       * 两条都不成必须按原位置放回队列，绝不能把用户写的消息弄丢。
       */
      case "expedite_follow_up": {
        if (this.abortInFlight) {
          // abort 还没收尾：steer 会进一个马上被 pi 丢掉的车队，原样留在队列里等重试。
          return this.emitFollowUpQueue(this.followUpQueue.snapshot());
        }
        const { item, index, snapshot } = this.followUpQueue.take(
          command.id as string,
          command.expectedRevision as number,
        );
        this.emitFollowUpQueue(snapshot);
        const images = item.images?.length ? { images: item.images } : undefined;
        let streaming = false;
        try {
          streaming = this.inner.isStreaming;
        } catch {
          streaming = false;
        }
        if (streaming) {
          // 立即发送 = 打断当前这一轮。steer 只会在当前工具调用跑完后才注入
          // （pi 文档：delivered after the current assistant turn finishes its tool calls），
          // 长工具下界面会一直停在「投递中…」；所以先 abort，再把消息提到队首派发。
          this.emitFollowUpQueue(this.followUpQueue.restoreFront(item));
          this.abortInFlight = true;
          this.suppressQueuedDispatchOnSettled = true;
          try {
            const abortStartedAt = Date.now();
            await this.abortInnerBounded(AgentSessionWrapper.stuckAbortWaitMs);
            this.declareUndeliveredEchoes("这一轮已停止，这条消息没进会话。", abortStartedAt);
            if (this.runStartedAt <= abortStartedAt) {
              endWatchSession(this.sessionId);
              this.openLateEventWindow();
            }
          } finally {
            this.abortInFlight = false;
          }
          this.suppressQueuedDispatchOnSettled = false;
          this.kickQueuedDispatch();
          return this.withSession(this.followUpQueue.snapshot());
        }
        // 这一轮的 agent_end 还在路上：settled 之后会自动派发队首。
        // 把它提到队首 = 收尾后立刻发，既不跟收尾抢 runStartedAt，也不会让
        // 消息永远停在队列里（以前这里直接开 prompt，被拒收后就成了死队列）。
        if (this.pendingAgentEnd) {
          const front = this.emitFollowUpQueue(this.followUpQueue.restoreFront(item));
          this.queuedDispatchRetries = 0;
          this.suppressQueuedDispatchOnSettled = false;
          return front;
        }
        // 真空闲才开新一轮，而且要和 `case "prompt"` 撞同一道闸门：判空闲的
        // 一瞬间流可能又起来了，这里拒收会明确报错，而不是让消息悄悄回队列。
        if (!(await this.recoverStuckStream())) {
          this.emitFollowUpQueue(this.followUpQueue.restoreAt(index, item));
          throw new Error("Session is streaming");
        }
        try {
          await this._binding.catch(() => undefined);
          if (this.resourcesChanged) await this.reloadResources();
        } catch (error) {
          this.emitFollowUpQueue(this.followUpQueue.restoreAt(index, item));
          throw error;
        }
        this.suppressQueuedDispatchOnSettled = false;
        this.runStartedAt = Date.now();
        const watch = item.clientMessageId ? { landed: false } : null;
        if (item.clientMessageId && watch) {
          this.expectUserEcho({ clientMessageId: item.clientMessageId, message: item.message });
          this.echoLandingWatches.set(item.clientMessageId, watch);
        }
        this.emitFollowUpDispatched(item);
        // prompt 是后台跑的（不能 await 到整轮结束才回命令响应），
        // 但它**拒绝**了就说明这一轮根本没起来：按原位置放回队列 + 明确报错 +
        // 有限重试，别让用户的这条消息在队列里无声地待到天荒地老。
        const failed = (error: unknown) => {
          const landed = watch?.landed ?? false;
          if (item.clientMessageId) this.echoLandingWatches.delete(item.clientMessageId);
          if (landed) {
            // 已经回显进会话的消息不能再放回队列：那会让会话里多出第二条「你」。
            this.emitAgentError(
              "立即发送失败：" + (error instanceof Error ? error.message : String(error)),
            );
            return;
          }
          this.emitFollowUpQueue(this.followUpQueue.restoreAt(index, item));
          if (item.clientMessageId) {
            this.pendingUserEchoes = this.pendingUserEchoes.filter(
              (echo) => echo.id !== item.clientMessageId,
            );
          }
          this.emitAgentError(
            "立即发送失败：" +
              (error instanceof Error ? error.message : String(error)) +
              "（消息已放回队列）",
          );
          this.scheduleQueuedDispatchRetry();
        };
        try {
          this.startStuckWatchdog();
          void this.inner.prompt(item.message, images).then(
            () => {
              this.queuedDispatchRetries = 0;
              if (item.clientMessageId) this.echoLandingWatches.delete(item.clientMessageId);
            },
            failed,
          );
        } catch (error) {
          // prompt 同步抛出也必须走同一条回滚：消息不能弄丢。
          failed(error);
        }
        return this.withSession(this.followUpQueue.snapshot());
      }

      case "get_tools": {
        const all: ToolInfo[] = this.inner.getAllTools();
        const active = new Set<string>(this.inner.getActiveToolNames());
        return all.map((t) => ({
          name: t.name,
          description: t.description,
          active: active.has(t.name),
        }));
      }

      case "set_tools": {
        const toolNames = (command.toolNames as string[]) ?? [];
        this._toolPreset = this.inferPresetFromTools(toolNames);
        if (this._agentMode === "plan") this._toolPresetBeforePlan = this._toolPreset;
        this.applyAgentMode(this._agentMode);
        return null;
      }

      case "prewarm": {
        // 手动预热（设置页/诊断用）：用 maxTokens:1 重放当前前缀。
        const result = await warmPromptPrefix(this.inner);
        this.recordPrewarm(result);
        return result;
      }

      case "set_agent_mode": {
        const mode = command.mode;
        if (!isAgentMode(mode)) throw new Error(`Invalid agent mode: ${String(mode)}`);
        this.setAgentMode(mode);
        return { agentMode: this._agentMode, toolPreset: this._toolPreset };
      }

      case "collab_lane": {
        const target = command.mode;
        if (target !== "solo" && target !== "collab") throw new Error("Invalid lane mode: " + String(target));
        const laneCwd = this.inner.sessionManager.getHeader()?.cwd ?? process.cwd();
        const current = laneFor(this.sessionId);
        if (target !== current.mode) {
          const result = switchLane({
            sessionId: this.sessionId,
            to: target,
            running: this.inner.isStreaming,
            dirty: await dirtyWorktreeFiles(laneCwd),
            allowDirty: command.allowDirty === true,
          });
          if (!result.ok) {
            return { ok: false, mode: current.mode, reason: result.reason ?? null, blockedBy: result.blockedBy ?? [] };
          }
          recordLane(this.sessionId, target);
          /* 退出协作就把常驻席位收掉：不然队列会替一个已经结束的会话继续攒活。 */
          if (target === "solo") closeSeatQueue(this.sessionId);
        }
        /* 重新算一遍工具集：切进协作就把写工具摘掉，切回 solo 就还回去。 */
        this.applyAgentMode(this._agentMode);
        return { ok: true, mode: laneFor(this.sessionId).mode };
      }

      /**
       * worker 自己写一行状态行（`working: 接手 …` / `blocked: …`）。
       *
       * 前缀不合法不抛异常：返回 ok:false + 原因，让写的一方自己改格式 ——
       * 这也是那个「写了但没生效」永远查不出来的根源。
       */
      case "crew.status": {
        const requestedCwd = typeof command.cwd === "string" ? command.cwd.trim() : "";
        const cwd = requestedCwd || this.inner.sessionManager.getHeader()?.cwd || process.cwd();
        return appendCrewStatus({
          cwd,
          agentId: typeof command.agentId === "string" ? command.agentId : "",
          line: typeof command.line === "string" ? command.line : "",
        });
      }

      case "collab_solo_finish": {
        const sha = typeof command.sha === "string" ? command.sha.trim() : "";
        if (!sha) throw new Error("collab_solo_finish 需要 sha");
        const finishCwd = this.inner.sessionManager.getHeader()?.cwd ?? process.cwd();
        return await finishSoloLane({
          sessionId: this.sessionId,
          repo: finishCwd,
          sha,
          exec: runHostExec,
          ...(typeof command.command === "string" ? { command: command.command } : {}),
          ...(Array.isArray(command.args) ? { args: (command.args as unknown[]).map(String) } : {}),
          ...(command.allowRedVerify === true ? { allowRedVerify: true } : {}),
        });
      }

      case "extension_ui_response": {
        if (!this._uiBridge) throw new Error("No extension UI bridge");
        const id = command.id as string;
        if (typeof id !== "string" || !id) throw new Error("extension_ui_response requires id");
        const err = this._uiBridge.respond({
          id,
          confirmed: command.confirmed as boolean | undefined,
          value: command.value as string | undefined,
          cancelled: command.cancelled as boolean | undefined,
        });
        if (err) throw new Error(err);
        return null;
      }

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      default:
        throw new Error(`Unsupported command: ${type}`);
    }
  }

  /**
   * Workaround for DeepSeek thinking format compat: pi's setThinkingLevel clamps
   * xhigh→high when supportsXhigh()===false, but for models with deepseek thinking
   * format, the compat layer (reasoningEffortMap maps xhigh→max) needs the raw
   * xhigh value. Force the state back.
   *
   * This hack is isolated here (not inlined in set_thinking_level case) so it's
   * easy to remove once pi's setThinkingLevel handles compat internally.
   * Tracked in upstream pi issue (TODO: link).
   *
   * Once pi's setThinkingLevel handles compat internally, remove this method
   * and the call site in the set_thinking_level case above.
   *
   * @returns true if the workaround was applied, false otherwise.
   */
  private applyDeepSeekXhighWorkaround(level: string): boolean {
    if (level !== "xhigh") return false;
    const model = this.inner.model as { compat?: { thinkingFormat?: string } } | null;
    if (model?.compat?.thinkingFormat !== DEEPSEEK_THINKING_FORMAT) return false;
    const state = this.inner.agent?.state as { thinkingLevel?: string } | undefined;
    if (!state) return false;
    state.thinkingLevel = "xhigh";
    return true;
  }

  async destroy(): Promise<void> {
    if (!this._alive) return;
    this._alive = false;
    /* 只释放自己的锁：别人的锁不许多手（releaseSessionLock 内部再校验一次 pid）。 */
    try {
      const lockCwd = this.inner?.sessionManager?.getHeader?.()?.cwd;
      /* 带 sessionId：同 pid 的另一个会话收尾不该删掉本会话的锁。 */
      if (lockCwd) releaseSessionLock(lockCwd, process.pid, this.sessionId);
    } catch {
      /* 同上。 */
    }
    forgetSessionActivity(this.sessionId);
    this.stopSettleWatchdog();
    this.stopStuckWatchdog();
    this.clearQueuedDispatchRetry();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // Unsubscribe BEFORE aborting. abort() emits terminal events (agent_end,
    // agent_error, …) as it tears down the loop; with the SSE listener still
    // attached, those would be delivered to a stream that is about to close
    // (previously papered over by the per-listener try/catch, M2). Detaching
    // first shrinks that delivery window to ~zero.
    // Await unsubscribe in case pi's subscribe() returns an async cleanup fn
    // in the future. Current type is `() => void` (sync) — awaiting a void
    // expression is a no-op but future-proof.
    try {
      await this.unsubscribe?.();
    } catch (err) {
      console.error("Error during unsubscribe:", err);
    }
    // Terminate the inner pi agent loop. Without this, a forked/deleted
    // session keeps running and writing its .jsonl (snapshot after fork is
    // lost; DELETE fails on Windows with EPERM because the file is open), and
    // stale wrappers accumulate live AgentSessions holding runtime resources.
    // Best-effort: abort() is a no-op when the loop is already idle.
    await this.abortInnerBounded(AgentSessionWrapper.stuckAbortWaitMs);
    try {
      this._uiBridge?.destroy();
    } catch (err) {
      console.error("Error destroying UI bridge:", err);
    }
    this._uiBridge = null;
    try {
      await this.inner.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
    } catch (err) {
      console.error("Error shutting down extensions:", err);
    }
    try {
      this.inner.dispose?.();
    } catch (err) {
      console.error("Error disposing inner agent session:", err);
    }
    for (const cb of this.onDestroyCallbacks) {
      try {
        await cb();
      } catch (err) {
        console.error("Error in onDestroy callback:", err);
      }
    }
    this.onDestroyCallbacks = [];
  }
}

// ============================================================================
// Session registry
// ============================================================================

const registry = new Map<string, AgentSessionWrapper>();
const startLocks = new Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>>();

export type StartRpcSessionOptions = {
  toolNames?: string[];
  agentMode?: AgentMode;
  toolPreset?: ToolPreset;
};

function normalizeStartOptions(
  toolNamesOrOpts?: string[] | StartRpcSessionOptions
): StartRpcSessionOptions {
  if (Array.isArray(toolNamesOrOpts)) return { toolNames: toolNamesOrOpts };
  return toolNamesOrOpts ?? {};
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  return registry;
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  return startLocks;
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

/** Internal registry access for host-side introspection and tests. */
export function getRpcSessionRegistry(): Map<string, AgentSessionWrapper> {
  return getRegistry();
}

/** Live sessions (used by health, model refresh and shutdown). */
/**
 * 活会话集合变化的通知口（Host 的 agents 主题靠它推快照）。
 * 刻意极简：只通知"集合变了"，快照由订阅方自己取，避免这里持有视图状态。
 */
const sessionChangeListeners = new Set<() => void>();

export function onRpcSessionsChanged(listener: () => void): () => void {
  sessionChangeListeners.add(listener);
  return () => {
    sessionChangeListeners.delete(listener);
  };
}

function notifyRpcSessionsChanged(): void {
  for (const listener of sessionChangeListeners) {
    try {
      listener();
    } catch {
      /* 通知方的问题不该影响会话生命周期 */
    }
  }
}

export function listRpcSessions(): AgentSessionWrapper[] {
  return [...getRegistry().values()].filter((session) => session.isAlive());
}

/** Destroy every live session so JSONL writes are flushed before the host exits. */
export async function destroyAllRpcSessions(): Promise<number> {
  const sessions = listRpcSessions();
  await Promise.allSettled(sessions.map((session) => session.destroy()));
  getRegistry().clear();
  return sessions.length;
}

export function updateSessionCodemode(enabled: boolean, mode?: CodemodeMode): void {
  for (const session of getRegistry().values()) {
    session.setCodemodeEnabled(enabled);
    if (mode) session.setCodemodeMode(mode);
  }
}

export function requestSessionResourceReload(cwd?: string): void {
  for (const session of getRegistry().values()) {
    if (!cwd || session.inner.sessionManager.getHeader()?.cwd === cwd) session.requestResourceReload();
  }
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * Pass toolNames to pre-configure active tools (empty array = all tools disabled).
 */
/**
 * 冷启动窗口里的派发队列。
 *
 * ensure 在跑（locks 里有这个会话）时，prompt 不该被拒成 SESSION_NOT_FOUND，
 * 也不该让调用方等到会话热起来 —— 先入队、立刻回执，会话一热马上投递。
 * 人感知到的只有一次 RPC 往返。
 */
const pendingCommands = new Map<string, Array<Record<string, unknown>>>();

export function queueDuringStart(sessionId: string, command: Record<string, unknown>): boolean {
  if (!getLocks().get(sessionId)) return false;
  const bucket = pendingCommands.get(sessionId) ?? [];
  bucket.push(command);
  pendingCommands.set(sessionId, bucket);
  return true;
}

/**
 * rust-core 侧件探测结果缓存几秒。
 *
 * 这个回调在每次冷启动装载扩展时都会被问一次，答案却要读 MCP 配置文件（磁盘 IO）。
 * 同一个 agentDir 的答案短时间内不会变，缓存住就少一次同步读。
 */
const rustCoreReadyCache = new Map<string, { at: number; ready: boolean }>();

function rustCoreReady(agentDir: string): boolean {
  const hit = rustCoreReadyCache.get(agentDir);
  const now = Date.now();
  if (hit && now - hit.at < 5_000) return hit.ready;
  let ready = false;
  try {
    ready = hasCoreMcpServer(readMcpConfig("global", undefined, { agentDir }));
  } catch {
    ready = false;
  }
  rustCoreReadyCache.set(agentDir, { at: now, ready });
  return ready;
}

/**
 * 压缩档案目录 = `<会话目录>/ctx`。
 *
 * 单独抽出来是因为压缩回调拿到的 session 是刻意放宽成 `never` 的（它可能还没建好），
 * 直接点属性会 typecheck 失败；这里统一兜住"没会话 / 没目录 / 抛错"三种情况。
 */
function archiveDirFor(session: unknown): string | undefined {
  try {
    const dir = (session as { sessionManager?: { getSessionDir?: () => string } } | null)?.sessionManager?.getSessionDir?.();
    return typeof dir === "string" && dir.length > 0 ? contextStoreDir(dir) : undefined;
  } catch {
    return undefined;
  }
}

export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string,
  toolNamesOrOpts?: string[] | StartRpcSessionOptions
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const registry = getRegistry();
  const locks = getLocks();
  const opts = normalizeStartOptions(toolNamesOrOpts);

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const starting = (async () => {
    /**
     * 冷启动分段计时（PIFORGE_DEBUG_ENSURE=1）：ensure 要读 jsonl、装几十个扩展、
     * 起 MCP，必须能一眼看出几十秒花在哪一段，否则只能靠猜去优化。
     */
    const t0 = Date.now();
    const lap = (stage: string) => {
      if (process.env.PIFORGE_DEBUG_ENSURE === "1") {
        console.log("[ensure]", sessionId.slice(0, 8), stage, Date.now() - t0 + "ms");
      }
    };
    lap("start");
    const {
      SessionManager,
      getAgentDir,
      DefaultResourceLoader,
    } = await import("./sdk-adapter.ts");
    lap("sdk-import");
    const agentDir = getAgentDir();
    const desktop = readDesktopSettings(agentDir);
    /**
     * 按需域：环境变量 > 设置项 `onDemandDomains` > 默认（shell）。
     * 解析结果写进 domain-tools 的运行期状态，声明/合成/棘轮都用同一份。
     */
    const onDemand = resolveOnDemandDomains({
      env: process.env,
      settings: desktop.onDemandDomains ?? null,
    });
    setRuntimeOnDemandDomains(onDemand.domains);

    const sessionManager = sessionFile
      ? SessionManager.open(sessionFile, undefined)
      : SessionManager.create(cwd, undefined);
    lap("jsonl-open " + (sessionManager.getEntries() as unknown[]).length + " entries");
    // A branch selected while the session was cold must be honored before the
    // first prompt appends to the transcript.
    applyPendingSessionLeaf(sessionId, sessionManager);

    const storedMode = findLastAgentMode(sessionManager.getEntries() as never);
    const agentMode: AgentMode = isAgentMode(opts.agentMode)
      ? opts.agentMode
      : (storedMode ?? desktop.defaultAgentMode);
    let toolPreset: ToolPreset = isToolPreset(opts.toolPreset)
      ? opts.toolPreset
      : desktop.defaultToolPreset;

    // If caller passed explicit toolNames (legacy), infer preset when possible.
    if (opts.toolNames && !opts.toolPreset) {
      const key = [...opts.toolNames].sort().join(",");
      if (key === "") toolPreset = "none";
      else if (key === [...toolNamesForPreset("default")].sort().join(",")) toolPreset = "default";
      else if (key === [...toolNamesForPreset("full")].sort().join(",")) toolPreset = "full";
    }

    // memory 已改为按需域（tool_search 激活）；plan 模式的只读 recall 由 PLAN_TOOLS 显式带上。
    const effectiveTools = effectiveToolsForMode(agentMode, toolPreset);

    const modeRef: AgentModeRef = {
      current: agentMode,
      toolPreset,
      codemodeEnabled: desktop.codemodeEnabled ?? false,
      /** cwd 只用于用户消息的 <context> 块，不进 system prompt。 */
      getCwd: () => cwd,
      /** 提示词附加项：设置项默认开，用户关掉只是少几段静态文本。 */
      promptAddons: {
        outputStyle: desktop.outputStyleGuidelines !== false,
        responseLanguage: desktop.responseLanguageGuideline !== false,
        collab: desktop.collabGuidelines !== false,
      },
    };
    /**
     * 历史压缩扩展必须在 resourceLoader 之前注册，但它要读的分支 / 模型
     * 只有 session 建好之后才有 —— 用一个可变引用接上。
     */
    let sessionForCompaction: AgentSessionLike | null = null;
    /**
     * codemode 模式：`only`（默认）普通工具不再声明给模型，全部经脚本调用（提示词少
     * 一整套 schema + 天然批量，代价是脚本内的输出只能整批返回，靠嵌套进度事件缓解）；
     * `on` 时工具照常逐条声明，脚本只是第二种调用方式。用可变对象传给 SDK，
     * 设置页切换后下一条消息就生效。
     */
    const codemodeOptions: { mode: CodemodeMode } = { mode: desktop.codemodeMode ?? "only" };
    const handoffBlock = resolveHandoffEnabled(agentDir, cwd, desktop)
      ? buildHandoffBlock(cwd)
      : null;
    // 归属摘要要会话 id，而会话是这之后才建出来的：先放个可回填的引用。
    const attributionRef = { sessionId: "" };
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      /**
       * 上下文文件（AGENTS.md / CLAUDE.md）注入：项目级 > 全局 > 默认开。
       * 关掉能省掉 system prompt 里的固定文本；代价是前缀缓存换 key，重启后第一轮全量计费。
       */
      noContextFiles: !resolveContextFilesEnabled(agentDir, cwd, desktop),
      /**
       * 会话接续：上个会话留下的 HANDOFF.md（没有该文件 → 完全不注入，
       * 现有项目行为一字不变）。内容全会话不变，落在前缀缓存里。
       */
      ...(handoffBlock ? { appendSystemPrompt: [handoffBlock] } : {}),
      extensionFactories: [
        createCodemodeExtension(codemodeOptions),
        createToolSearchExtension(),
        /**
         * `only` 模式下把侧件的暴露方式换成 `codemode`：SDK 只让脚本调
         * `codemode`/`deferred` 与当前 active 的 `direct` 工具，而 `only` 模式
         * 恰好不声明任何工具 —— 不换的话侧件在脚本里也调不到。
         */
        createMcpExtension({
          /**
           * 冷启动不等 MCP 握手。
           *
           * 上游默认 startupWaitMs = 10s：任何一个 server 握手慢，整个会话创建
           * 就陪它等满 10 秒 —— 而这十个 server 里，第一条消息根本用不到几个。
           * 置 0 后连接在后台继续，工具连上就增量注册；人说话的那一刻不再为它买单。
           */
          startupWaitMs: 0,
          loadConfig: (ctx) =>
            applyCoreExposureForMode(
              loadDesktopMcpConfig(agentDir, ctx.cwd, ctx.isProjectTrusted()),
              desktop.codemodeMode ?? "only",
            ),
        }),
        desktopApprovalInlineExtension(modeRef),
        createDesktopAttributionExtension(attributionRef, cwd),
        // tool_search 结果必须只含可调用的 wire name（旧注册名会让模型调不通）。
        desktopToolSearchAlignmentInlineExtension(),
        // 每轮增量去重：重复 read / 重复命令只回一句或尾部差异（错误永远完整返回）。
        desktopDedupeInlineExtension(),
        // DeepSeek 时段折扣：message_end 按消息时间套官方空闲时段五折，持久化前生效。
        deepseekBillingInlineExtension(),
        // 工具护栏：shell 类工具补默认超时 + 封顶（防单条长驻调用把整批挂死），
        // 单批并行过多时追加一次提醒。只补参数 / 只在超时错误后追加一句改法，不改正常结果。
        desktopToolGuardInlineExtension({ agentDir, isLoopEnabled: () => desktop.loopEnabled === true }),
        // 会话隔离：跨会话共享配额（全局 + 单会话），超额调用在 tool_call 里排队而不是同时开跑。
        // 必须排在审批扩展之后——被审批拦下的调用不能先占槽位。
        desktopToolSchedulerInlineExtension({ getSessionKey: () => sessionId }),
        // 跨会话改动署名：别的会话改过的文件，read 时尾部多一行"谁改的"。
        // 必须排在去重之后（去重先判等，署名再追加文本，顺序反了会污染去重哈希）。
        desktopFileOriginInlineExtension(),
        // 上下文压缩：**何时压**交给 pi 自己的策略（`shouldCompact` =
        // `contextWindow - reserveTokens`，1M 窗口约 983k 才触发），PiForge 只接管
        // **摘要正文**，让它固定输出简洁的中文检查点（pi 内置提示词是英文模板）。
        // 自研触发策略（窗口 × 0.8 / 成本硬顶 / 2h 会话）只在
        // `PIFORGE_DESKTOP_COMPACTION=1` 时接管，默认关。
        desktopCompactionInlineExtension({
          getEntries: () => (sessionForCompaction?.sessionManager.getBranch() ?? []) as never,
          /**
           * 压缩档案目录：即将被丢弃的工具输出原文先落盘，摘要末尾给可寻址索引。
           * 与运行期外置共用同一个开关（`PIFORGE_CONTEXT_PAGING=0` 时整条路关掉）。
           */
          archiveDir: contextPagingEnabled() ? archiveDirFor(sessionForCompaction) : undefined,
          getTarget: () => ({
            model: sessionForCompaction?.model,
            modelRuntime: sessionForCompaction?.modelRuntime as never,
          }),
          /**
           * 默认**不**接管触发时机，交给 pi 原生 `shouldCompact`。
           *
           * 0522804 曾把这里改成默认接管并加了 15k 成本硬顶：动机是 1M 窗口下 pi
           * 永远不触发、长会话每轮重放旧工具输出很贵。但代价是对 1M 窗口模型每
           * 15k token 就压一次历史，正常对话被反复打断（一次会话能压两次）。
           * 现在反过来：默认原生，要省钱用 `PIFORGE_DESKTOP_COMPACTION=1` 显式打开，
           * 或用 `PIFORGE_CONTEXT_CEILING_TOKENS` 给一个自己认可的绝对值。
           */
          autoTrigger: process.env.PIFORGE_DESKTOP_COMPACTION === "1",
          log:
            process.env.PIFORGE_DEBUG_COMPACT === "1"
              ? (message, detail) => console.log(message, detail ?? "")
              : undefined,
        }),
        // 计划进度：设置项关掉时整个扩展不注册（工具 schema 与提示词一起消失）。
        desktopPlanInlineExtension({
          enabled: () => desktop.planProgressEnabled !== false,
        }),
        // 自动 loop：默认 dryRun（只跑调度不派活），要真跑得显式传 dryRun: false。
        // 实验功能：设置里 loopEnabled 打开才注册（工具 + 提示词一起消失）。
        desktopLoopInlineExtension({ isEnabled: () => desktop.loopEnabled === true }),
        // ask_user 是通用能力（默认开），不再跟 loop 那个实验开关走。
        desktopAskInlineExtension({ isEnabled: () => desktop.askUserEnabled !== false }),
        desktopLtmInlineExtension({ getCwd: () => cwd }),
        // 归属会话：进程终态唤醒要用它（PIFORGE_PROCESS_WAKE=1 才真叫醒，见 auto-resume.ts）。
        desktopProcessInlineExtension({ getCwd: () => cwd, getSessionId: () => sessionId }),
        // 后台任务（bg_task / bg_status / /task）：以前只挂在 ~/.pi 的 settings 包上，
        // 实测 host 用 extensionFactories 建会话时不生效；内联注册才能随打包走。
        desktopBgTaskInlineExtension({ enabled: () => desktop.bgTaskEnabled !== false }),
        desktopPowerShellInlineExtension(() => cwd),
        desktopOutputStyleInlineExtension({
          enabled: () => modeRef.promptAddons?.outputStyle !== false,
        }),
        // 多会话协作协议：先看 git / 每步提交 / 见到署名先 diff / 独立活走 worktree。
        desktopCollabGuidanceInlineExtension({
          enabled: () => modeRef.promptAddons?.collab !== false,
        }),
        // 自主决策约束：阻塞/岔路先自己挑可回滚的路，只有硬边界才问人。
        desktopAutonomyInlineExtension({
          enabled: () => modeRef.promptAddons?.collab !== false,
        }),
        /**
         * 重活优先用 Rust 侧件（search_text / list_files / repo_stats）。
         * 只在侧件真的配好时才注入：没装却教模型去调，只会换来一串「工具不存在」。
         */
        desktopRustCoreGuidanceInlineExtension({
          enabled: () => {
            try {
              return rustCoreReady(agentDir);
            } catch {
              return false;
            }
          },
        }),
        desktopBrowserInlineExtension(),
        desktopTerminalInlineExtension({ getCwd: () => cwd }),
        // codemode 超时后槽位可能仍被占：从错误文案推断一行日志（只读，不改结果）。
        desktopCodemodeObserverInlineExtension(),
        // 写盘归属：撤回文件改动时只反打本会话这一轮（别的会话的未提交改动不动）。
        desktopFileWriteInlineExtension(),
        desktopSkillStatsInlineExtension({ cwd }),
        desktopImageInlineExtension(),
        desktopDecisionInlineExtension(),
        desktopToolOutputInlineExtension(),
        desktopSubagentInlineExtension(),
        desktopBoardInlineExtension(),
        desktopFabricInlineExtension(),
        desktopHerdrInlineExtension(),
        desktopPluginInlineExtension(),
        desktopOrchestratorInlineExtension({
          isContractGateEnabled: () => desktop.taskContractGateEnabled !== false,
        }),
        /** 必须最后加载：它要读前面各扩展登记的动作。 */
        desktopDomainInlineExtension(),
      ],
    });
    await resourceLoader.reload();
    lap("extensions-reload");

    /**
     * Windows 中文乱码修复：pi 的 bash 工具在 Windows 上走 Git Bash，
     * `ping` 这类 System32 程序按 ANSI 代码页（GBK）输出，被当成 UTF-8 解码后
     * 变成 U+FFFD（不可逆）。这里注册一个同名 bash 覆盖，执行前先 `chcp 65001`，
     * 让子进程按 UTF-8 输出（实测 ping 输出不再含乱码）。
     */
    const WIN_UTF8_PREFIX = "chcp.com 65001 > /dev/null 2>&1 || true";
    const customTools: ToolDefinition[] =
      process.platform === "win32"
        ? [
            createBashTool(cwd, { commandPrefix: WIN_UTF8_PREFIX }) as unknown as ToolDefinition,
          ]
        : [];

    const { session: inner } = await createHostAgentSession({
      cwd,
      agentDir,
      sessionManager,
      resourceLoader,
      customTools,
      // Keep the registry open for MCP tools discovered after session_start.
      // Desktop policy selects declarations and checks every execution.
      noTools: "builtin",
    });

    lap("session-create");
    sessionForCompaction = inner as unknown as AgentSessionLike;
    attributionRef.sessionId = inner.sessionId;
    // 缓存保活：把「原始设置 → 有效模式」落到会话上（桌面默认 idle）。
    const cacheWarmingMode = applyCacheWarmingPolicy(
      inner as unknown as AgentSessionLike,
      (inner.settingsManager.getSettings() as { cacheWarming?: unknown } | undefined)?.cacheWarming
    );

    if (effectiveTools.length > 0) {
      inner.setActiveToolsByName(canonicalToolOrder([...effectiveTools, ...inner.getActiveToolNames()]));
    }

    // Pi 0.87+ systemPrompt is read-only. The desktop before_agent_start hook
    // supplies an empty prompt when the tool preset is none.

    // AgentSession is structurally compatible with AgentSessionLike; cast keeps
    // our thin facade free of full ExtensionUIContext coupling.
    const wrapper = new AgentSessionWrapper(inner as unknown as AgentSessionLike, { modeRef });
    wrapper.initPolicy(agentMode, toolPreset, desktop.codemodeEnabled ?? false);
    wrapper.attachCodemodeOptions(codemodeOptions);

    const bridge = new ExtensionUiBridge(
      (event) => {
        wrapper.emitEvent(event);
      },
      // 审批/提问对话框同时对外发 interrupt/resume（走会话事件流）。
      (signal) => publishAgentSignal(inner.sessionId as string, [signal]),
      // 对话框挂起 = 在等用户：看门狗别把这当成卡顿。
      (count) => noteUserWaiting(inner.sessionId as string, count > 0),
    );
    wrapper.attachUiBridge(bridge);
    attachSessionStream(wrapper);
    // 看门狗登记必须在 start() 之前：session_start 阶段就可能已有事件到达。
    registerWatchSession(inner.sessionId as string, cwd);

    wrapper.start();

    // Bind after handing the wrapper back: an extension can block in
    // session_start (e.g. ctx.ui.input) and the caller must be able to return
    // the session id first so the renderer can show the dialog. `send`
    // (prompt path) awaits this promise.
    const bound = (async () => {
      if (typeof inner.bindExtensions === "function") {
        await inner.bindExtensions({
          uiContext: bridge as unknown as Parameters<NonNullable<AgentSessionLike["bindExtensions"]>>[0]["uiContext"],
          mode: "rpc",
        });
      }
      wrapper.applyAgentMode(agentMode);
      lap("bound");
    })();
    wrapper.setBinding(bound);

    /**
     * 首轮预热**不挂在 binding 上**：binding 是每条 prompt 的必经等待点，把一次
     * 真实模型往返塞进去，等于冷启动后的第一条消息白等一个 RTT（几十秒都可能）。
     * 预热仍然在 applyAgentMode 落地之后跑（前缀才和真实请求一致），但它是旁路：
     * 真 prompt 一开跑就放弃补这次热身。
     */
    void bound
      .then(async () => {
        if (cacheWarmingMode === "off" || !wrapper.warmStillWanted) return;
        if (!hasReplayablePrefix(inner as unknown as AgentSessionLike)) return;
        if (process.env.PIFORGE_DEBUG_ENSURE === "1") lap("prewarm-start");
        const result = await warmPromptPrefix(inner as unknown as AgentSessionLike);
        wrapper.recordPrewarm(result);
        if (process.env.PIFORGE_DEBUG_CACHE === "1") {
          console.log("[cache] prewarm", result.sent ? "sent" : "skipped", result.reason);
        }
      })
      .catch(() => undefined);

    const realSessionId = inner.sessionId as string;

    wrapper.onDestroy(() => forgetWatchSession(realSessionId));

    // Ownership guard on the registry delete: destroy() is async and only runs
    // onDestroy callbacks after awaiting abort/unsubscribe, so a NEWER wrapper
    // started for the same id during that window can already be registered
    // here. An unconditional delete would evict the live wrapper (P2-4).
    wrapper.onDestroy(() => {
      if (registry.get(realSessionId) === wrapper) {
        registry.delete(realSessionId);
        notifyRpcSessionsChanged();
      }
    });
    registry.set(realSessionId, wrapper);
    notifyRpcSessionsChanged();

    /* 冷启动期间排队的命令：会话一热立刻投，投递失败要报给界面，不能静默吞掉。 */
    const queued = [
      ...(pendingCommands.get(sessionId) ?? []),
      ...(realSessionId === sessionId ? [] : (pendingCommands.get(realSessionId) ?? [])),
    ];
    pendingCommands.delete(sessionId);
    pendingCommands.delete(realSessionId);
    for (const command of queued) {
      void wrapper.send(command).catch((error: unknown) => {
        wrapper.reportError(error instanceof Error ? error.message : String(error));
      });
    }

    return { session: wrapper, realSessionId };
  })().finally(() => locks.delete(sessionId));

  locks.set(sessionId, starting);
  return starting;
}
