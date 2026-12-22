import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { ensureSuperagentStarted, setPreferredSession, superagentCard, superagentCardFor, superagentOverview, superagentSetPaused } from "./superagent/service.ts";
import {
  HANDSHAKE_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  hostError,
  negotiateCapabilities,
  protocolMajorsCompatible,
  type ClientFrame,
  type HostErrorCode,
  type HostFrame,
} from "../contract/protocol.ts";
import {
  GLOBAL_TOPIC_EVENT,
  type GlobalTopic,
  type HostEventPayloads,
  type HostEventTopic,
} from "../contract/events.ts";
import { parseClientFrame } from "../contract/guards.ts";
import { buildApiRequest, dispatchApiRequest } from "./api-router.ts";
import { hostPhase } from "./host-phases.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { getCollabBoard } from "./collab-board.ts";
import { resolveBoardScope } from "./board-scope.ts";
import { collectSessionHealth, type SessionHealth } from "../lib/collab/session-health.ts";
import { MERGE_AUTHORITIES, TASK_DELIVERY_MODES } from "../lib/collab/task-brief.ts";
import { decideLoopTask } from "./loop-decide.ts";
import { readLoopStatus } from "./loop-status.ts";
import { abortIteration } from "./loop-iteration.ts";
import type { HostHealth } from "../contract/methods.ts";
import type { McpConnectionConfig } from "../contract/domains/mcp.ts";
import type { DecisionQuestion } from "../contract/domains/aux-models.ts";
import { validateAgentCommand } from "../lib/agent-commands.ts";
import { isAgentMode, isToolPreset } from "../lib/approval-policy.ts";
import {
  applyTrustDecision,
  evaluateProjectTrust,
  isTrustOptionId,
} from "../lib/project-trust-desktop.ts";
import {
  destroyAllRpcSessions,
  getRpcSession,
  getRpcSessionRegistry,
  listRpcSessions,
  onRpcSessionsChanged,
  queueDuringStart,
  requestSessionResourceReload,
  startRpcSession,
  updateSessionCodemode,
} from "./rpc-manager.ts";
import { ensureRecommendedPiSettings } from "./settings-defaults.ts";
import { ensureRecommendedMcpServer } from "./mcp-defaults.ts";
import { isCodemodeMaxWorkers, isCodemodeMode } from "../lib/desktop-settings.ts";
import { applyCodemodeWorkerPool, formatCodemodeWorkerPoolLine } from "./codemode-worker-pool.ts";
import {
  getSessionStreamState,
  subscribeSessionStream,
  type SessionSubscription,
  type StreamEvent,
} from "./session-events.ts";
import type { AgentEvent } from "../contract/agent-events.generated.ts";
import { deleteSession, renameSession } from "./session-admin.ts";
import { removeDiscovery, writeDiscovery } from "./client-discovery.ts";
import { cloneSessionToWorktree, GitWorktreeError } from "./workspace-clone.ts";
import { getSessionOnlyTrustMap } from "./trust-store.ts";
import {
  AccessDeniedError,
  addAllowedRoot,
  authorizePath,
  getAllowedRoots,
  getActiveScope,
  setActiveScope,
} from "./allowed-roots.ts";
import {
  pushBrowserSnapshot,
  recordBrowserPoll,
  resolveBrowserCommand,
  takeBrowserCommands,
  type BrowserCommandResult,
  type BrowserPageSnapshot,
} from "./browser-bridge.ts";
import { getMemoryService } from "./ltm/service.ts";
import { isBusyError } from "./ltm/sqlite-backend.ts";
import {
  isLtmDisabledError,
  isStatsNotSupportedError,
  parseForgetBody,
  parseLimit,
  parseRememberBody,
} from "./ltm/http.ts";
import {
  listManagedProcesses,
  onManagedProcessesChange,
  forceStopManagedProcess,
  hasFailedProcessCleanup,
  removeManagedProcessEntry,
  restartManagedProcess,
  sendManagedProcessInput,
  startManagedProcess,
  stopAllManagedProcesses,
  stopManagedProcess,
} from "./managed-processes.ts";
import {
  ensureProcessInstanceState,
  getProcessInstanceId,
  shutdownProcessInstanceState,
} from "./process-instance-store.ts";
import { reapOrphanedProcesses } from "./crash-reaper.ts";
import {
  clearAllBrowserSessionGrants,
  forgetSessionBrowserPermissions,
} from "./browser-permissions.ts";
import {
  clearTerminalLog,
  finishShellBlock,
  listTerminalBlocks,
  onTerminalLogChange,
  setShellOutput,
  startShellBlock,
} from "./terminal-log.ts";
import {
  cancelMcpLogin,
  closeAllMcpClients,
  getLoginStatus,
  isMcpAuthRequiredError,
  callMcpTool,
  listMcpResources,
  loginMcpServer,
  logoutMcpServer,
  McpServiceError,
  mcpAuthStatus,
  probeMcpServer,
  readMcpResource,
  refreshMcpAuth,
} from "./mcp-service.ts";
import { probeDevEnvironment } from "./dev-tools.ts";
import {
  listSubagentPools,
  listSubagents,
  onSubagentsChange,
  reclaimSubagent,
  setSubagentResident,
  stopAllSubagents,
  stopSubagent,
  spawnSubagent,
} from "./subagents.ts";
import type { SubagentLifecycleEvent } from "../contract/domains/subagents.ts";
import {
  getHerdrAgent,
  listHerdrAgents,
  onHerdrChange,
  sendHerdrMessage,
  spawnHerdrAgent,
  stopAllHerdrAgents,
  stopHerdrAgent,
  wakeFleetAgent,
} from "./herdr-manager.ts";
import { suppressAutoResumeOnce } from "./auto-resume.ts";
import {
  deleteFleetProfile,
  getFleetProfile,
  importFleetProfiles,
  listFleetProfiles,
  saveFleetProfile,
} from "./fleet-store.ts";
import { applyCodeToFile, FileApplyError } from "./file-apply.ts";
import {
  getSessionBranches,
  SessionBranchError,
  switchSessionBranch,
} from "./session-branches.ts";
import { clearPendingSessionLeaves, forgetPendingSessionLeaf } from "./session-branch-state.ts";
import {
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
  isToolOutputPath,
  readToolOutputPage,
} from "./tool-outputs.ts";
import {
  AuxModelError,
  classifyDecision,
  generateImage,
  getAuxCatalogue,
  invalidateAuxRuntime,
  readAuxConfig,
  setAuxConfig,
} from "./aux-models.ts";
import {
  CustomProviderError,
  listCustomProviders,
  removeCustomProvider,
  saveCustomProvider,
  syncCustomProvidersToModels,
} from "./custom-providers.ts";
import { createHostWebSocketServer, type HostWebSocketServer } from "./ws-server.ts";
import { FABRIC_FEATURES, type FabricFeature } from "../contract/domains/fabric.ts";
import { FabricService } from "./fabric/fabric-service.ts";
import { DISC_ANNOUNCE_PORT } from "./fabric/discovery.ts";
import { allowInboundPorts } from "./fabric/firewall.ts";
import { setFabricDispatch, setFabricFollowup } from "./desktop-fabric-extension.ts";
import { createSubagentRunner } from "./fabric/fabric-runner.ts";
import { createGitWorktreeProvider } from "./fabric/fabric-worktree.ts";
import {
  initPlugins,
  listPlugins,
  PluginManagerError,
  setPluginEnabled,
  stopPlugins,
} from "./plugin-manager.ts";
import {
  acceptIntervention,
  getTaskStatus,
  getWatchdogSnapshot,
  setWatchdogLocale,
  sessionCwdOf,
  setWatchdogStallMs,
  stopWatchdogTimer,
} from "./watchdog.ts";
import { getSessionActivity, onSessionActivityChange } from "./session-activity.ts";
import { readSessionUsage } from "./session-usage.ts";
import type { SessionUsageView } from "../contract/domains/session-activity.ts";
import { dispatchSeatAgents, dropSeatJobs } from "./board-dispatch.ts";
import { isInterventionAction, shouldInterruptTool } from "./intervention.ts";

import {
  listOrchestratorTasks,
  mergeBackOrchestratorTask,
  onOrchestratorChange,
  OrchestratorError,
  spawnOrchestratorTask,
  stopAllOrchestratorTasks,
  stopOrchestratorTask,
} from "./orchestrator.ts";

export interface AgentHostServerOptions {
  /** Named pipe path (Windows) or Unix domain socket path. */
  endpoint: string;
  /** Launch token shared with the client through the environment. */
  token: string;
  log?: (message: string) => void;
  onReady?: (endpoint: string) => void;
  onFatal?: (error: Error) => void;
}

export interface AgentHostServer {
  readonly endpoint: string;
  start(): Promise<void>;
  close(): Promise<void>;
  health(): HostHealth;
}

interface ConnectionState {
  socket: Socket;
  buffer: Buffer;
  handshaken: boolean;
  closed: boolean;
  handshakeTimer: NodeJS.Timeout | null;
  heartbeatTimer: NodeJS.Timeout | null;
  lastPongAt: number;
  pingNonce: number;
  /** 协商出的能力集（对端未声明则为空集）。 */
  features: FabricFeature[];
}

interface Subscription {
  id: string;
  connection: ConnectionState;
  topics: Set<GlobalTopic>;
  seq: number;
}

interface AgentSubscription {
  id: string;
  sessionId: string;
  connection: ConnectionState;
  stream: SessionSubscription;
}

const DEFAULT_LOG = (message: string) => {
  console.log(`[agent-host] ${message}`);
};

/** Coalesce chatty process/terminal output into at most ~4 events/second. */
const BROADCAST_INTERVAL_MS = 250;
/**
 * 按主题的合并窗口。
 *
 * agents 只回答"会话在不在跑"，晚 250ms 就是状态圆点慢半拍；进程/终端那些主题
 * 的输出是流式的，250ms 合并不是延迟而是必要的节流。100ms 足够挡掉 start/stop 抖动。
 */
const BROADCAST_INTERVAL_BY_TOPIC: Partial<Record<GlobalTopic, number>> = { agents: 100 };

/**
 * 每个活会话的整场用量（按日志算）。
 *
 * 每次推送都重新算一遍是**故意**的：readSessionUsage 内部按 (mtime, size)
 * 命中缓存，没变化就零成本返回同一对象；已冻结的会话更是直接返回缓存。
 * 所以"实时"与"冻结"两件事都落在同一个纯函数里，这里不需要额外状态。
 */
function sessionUsages(): SessionUsageView[] {
  const out: SessionUsageView[] = [];
  for (const [sessionId, session] of getRpcSessionRegistry()) {
    const usage = readSessionUsage(sessionId, session.sessionFile);
    if (!usage || (usage.turns === 0 && usage.tokens === 0)) continue;
    out.push(usage);
  }
  return out;
}

function broadcastIntervalFor(topic: GlobalTopic): number {
  return BROADCAST_INTERVAL_BY_TOPIC[topic] ?? BROADCAST_INTERVAL_MS;
}

/**
 * 可订阅主题白名单：**从 contract 的主题表派生**，不再手写。
 *
 * 手写的那版漏了 agents（和 fabric）：contract/events.ts 的 GlobalTopic 有它、
 * 广播也有它、客户端的 live-store 也在等它，唯独这里把它判成
 * "Unknown topic: agents" → E_INVALID_PARAMS → 前端 EventSource 每 5s 重连一次、
 * 一帧都收不到。表现就是面板上「计费永远是空的 / 主 Agent 没有工具行」，
 * 而所有单测与 visual 夹具都绿 —— 它们都不经过 host.subscribe。
 */
const GLOBAL_TOPICS: readonly GlobalTopic[] = Object.keys(GLOBAL_TOPIC_EVENT) as GlobalTopic[];

function tokensMatch(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

function prepareEndpoint(endpoint: string): void {
  if (process.platform === "win32") return;
  mkdirSync(path.dirname(endpoint), { recursive: true, mode: 0o700 });
  // The endpoint is generated once per app run and reused across host
  // restarts. A leftover socket file therefore belongs to a dead instance
  // (the app holds a single-instance lock); remove it before listening.
  if (existsSync(endpoint)) {
    try {
      unlinkSync(endpoint);
    } catch {
      // Best effort: listen() below will surface a real error.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function readOptionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" ? value : undefined;
}

export function createAgentHostServer(options: AgentHostServerOptions): AgentHostServer {
  const log = options.log ?? DEFAULT_LOG;
  const startedAt = Date.now();
  const sockets = new Set<ConnectionState>();
  const subscriptions = new Map<string, Subscription>();
  /**
   * 流式 `/api/**` 响应（SSE）的句柄：streamId → 取消函数 + 所属连接。
   * 连接断开时一并取消，避免 renderer 关窗后 Host 还在往死管道里泵数据。
   */
  const apiStreams = new Map<string, { close: () => void; state: ConnectionState }>();
  const agentSubscriptions = new Map<string, AgentSubscription>();
  const broadcastTimers = new Map<GlobalTopic, NodeJS.Timeout>();
  const lastBroadcastAt = new Map<GlobalTopic, number>();
  let server: Server | null = null;
  let closing: Promise<void> | null = null;
  /** 跨机 Fabric（配对 / 派活 / 产物）。懒创建：没人用就不产生身份文件与监听。 */
  let fabricService: FabricService | null = null;
  let connections = 0;
  let handshaked = 0;
  let requests = 0;
  let listenersDetached = false;
  /**
   * Fabric 的能力标签：来自环境变量（例如 PIFORGE_FABRIC_LABELS=gpu,build）。
   * 标签只在宿主内存与握手应答里，永不进 prompt —— 这是省 token 的关键。
   */
  function fabricLabels(): string[] {
    const raw = process.env.PIFORGE_FABRIC_LABELS ?? "";
    return raw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 8);
  }

  function getFabric(): FabricService {
    if (fabricService) return fabricService;
    const agentDir = getAgentDir();
    // Agent 侧派活工具接到这台机器的 Fabric 上（工具本身不带任何依赖）。
    setFabricDispatch((input) => getFabric().dispatch(input));
    setFabricFollowup((input) => getFabric().followup(input));
    fabricService = new FabricService({
      agentDir,
      appVersion: process.env.npm_package_version ?? "",
      labels: fabricLabels,
      log,
      // 有机器敲门要配对：推一条 fleet.changed，面板的 SSE 收到就立刻弹出确认框。
      onPairRequestNotice: (request) => {
        const payload: HostEventPayloads["fleet.changed"] = { agents: listHerdrAgents() };
        wsServer.publish("fleet.changed", payload);
        log(`fabric pair request from ${request.name} (${request.nodeId}) sas=${request.sas}`);
      },
      // 任务台账一变就推一条：面板从「15 秒轮询」变成「派出去立刻有一行」。
      onTasksChanged: () => scheduleBroadcast("fabric"),
      runner: createSubagentRunner(agentDir, {
        // 远程任务在独立 git worktree 里跑（拿得到 diff），找不到仓库就退回普通目录；
        // 无论如何都不碰本机当前工作区。
        prepareWorkspace: createGitWorktreeProvider(agentDir, { log }),
        log,
      }),
    });
    return fabricService;
  }

  /** 起监听 + 发现 + 断线对账；失败只记日志（端口被占、无网卡都不该让 Host 起不来）。 */
  async function startFabric(): Promise<void> {
    const fabric = getFabric();
    const started = await fabric.start();
    log(`fabric listening on ${started.port} (disc=${started.discPort ?? "off"}, node=${fabric.nodeId})`);
    // 入站放行：Windows 默认拦入站，而「发现」和「配对」都是出站动作，都能成功；
    // 只有配对之后的反向常驻连接要靠入站权限——被拦就是「配对成功、然后一直离线」。
    void allowInboundPorts({
      tcpPorts: [started.port],
      udpPorts: [DISC_ANNOUNCE_PORT, ...(started.discPort ? [started.discPort] : [])],
      log,
      markerPath: path.join(getAgentDir(), "fabric", "firewall-elevated.json"),
      // 跨设备 Fabric 一直没跑通，先禁掉自动提权弹 UAC：规则已存在仍会识别，缺了就记 needs-admin 等人手动配。
      elevate: false,
    }).then((result) => {
      if (result.status === "needs-admin" || result.status === "failed") {
        log(`fabric inbound allow ${result.status}: ${result.reason ?? ""} (${result.rules.join(", ")})`);
      }
    });
    void fabric
      .reconcile()
      .then((report) => {
        if (report.done.length > 0 || report.lost.length > 0) {
          log(`fabric reconcile: done=${report.done.length} lost=${report.lost.length}`);
        }
      })
      .catch((error: unknown) => log(`fabric reconcile failed: ${errorText(error)}`));
  }

  const wsServer: HostWebSocketServer = createHostWebSocketServer({
    token: options.token,
    log,
    capabilities: FABRIC_FEATURES,
    onCall: async (request) => {
      // Privileged operations requested by plugins go through this narrow
      // Host RPC surface. A plugin never gets fs/child_process itself.
      switch (request.method) {
        case "host.health":
          return health();
        /**
         * 活会话清单（快照端点）。推送流只在 start/stop 时广播，订阅者拿不到历史 ——
         * 页面晚开一步就等于永远不知道有人在跑，所以必须有这一条可读的快照。
         */
        case "session.list":
          return { sessions: listRpcSessions().map((session) => session.sessionId) };
        case "host.transport":
          return wsServer.info();
        case "plugins.list":
          return { plugins: listPlugins() };
        case "orchestrator.list":
          return { tasks: listOrchestratorTasks() };
        case "files.authorize": {
          const target = request.params.path;
          const mode = request.params.mode;
          if (typeof target !== "string" || (mode !== "read" && mode !== "write")) {
            throw new Error("files.authorize requires path and mode=read|write");
          }
          /*
           * 两个字段都给：老调用方（WebSocket 帧那条路）读 realPath，
           * 早期 RPC 调用方读 path。少一个就会让调用方拿到 undefined，
           * 再往下变成「文件不存在」——上传附件时的 404 就是这么来的。
           */
          const realPath = await authorizePath(target, mode);
          return { path: realPath, realPath };
        }
        case "processes.start": {
          const cwd = request.params.cwd;
          const command = request.params.command;
          if (typeof cwd !== "string" || typeof command !== "string") {
            throw new Error("processes.start requires cwd and command");
          }
          return { process: startManagedProcess({ cwd, command, owner: "agent" }) };
        }
        case "mcp.probe":
          return probeMcpServer(request.params as never);
        default:
          throw new Error(`Unsupported WebSocket method: ${request.method}`);
      }
    },
  });

  const offProcessesChange = onManagedProcessesChange(() => scheduleBroadcast("processes"));
  const offTerminalChange = onTerminalLogChange(() => scheduleBroadcast("terminal"));
  let lastSubagentEvent: SubagentLifecycleEvent | undefined;
  let pendingSubagentEvents: SubagentLifecycleEvent[] = [];
  const offOrchestratorChange = onOrchestratorChange((task) => {
    wsServer.publish("orchestrator.changed", { task });
  });
  // 常驻舰队的实时状态：面板靠这条主题同步（herdr 不再靠 2s 轮询）。
  const offHerdrChange = onHerdrChange(() => scheduleBroadcast("fleet"));
  /* 活会话集合：start/stop 各推一次，前端不再逐会话探活。 */
  const offSessionsChange = onRpcSessionsChanged(() => scheduleBroadcast("agents"));
  /* 主 Agent 的工具/思考也在同一条主题上推：多开一条流就多一次握手与切栏重连。 */
  const offSessionActivity = onSessionActivityChange(() => scheduleBroadcast("agents"));
  const offSubagentsChange = onSubagentsChange((event) => {
    if (event) {
      lastSubagentEvent = event;
      pendingSubagentEvents.push(event);
      if (pendingSubagentEvents.length > 100) pendingSubagentEvents.shift();
    }
    scheduleBroadcast("subagents");
  });

  function writeFrame(state: ConnectionState, frame: HostFrame): boolean {
    if (state.closed || state.socket.destroyed || !state.socket.writable) return false;
    try {
      state.socket.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function dropSubscription(subscription: Subscription): void {
    subscriptions.delete(subscription.id);
  }

  function sendEvent(
    subscription: Subscription,
    topic: GlobalTopic,
    payload: HostEventPayloads[HostEventTopic],
  ): void {
    subscription.seq += 1;
    const ok = writeFrame(subscription.connection, {
      kind: "evt",
      subscriptionId: subscription.id,
      seq: subscription.seq,
      topic: GLOBAL_TOPIC_EVENT[topic],
      payload,
    });
    if (!ok) dropSubscription(subscription);
  }

  function subscribersFor(topic: GlobalTopic): Subscription[] {
    const result: Subscription[] = [];
    for (const subscription of subscriptions.values()) {
      if (subscription.topics.has(topic)) result.push(subscription);
    }
    return result;
  }

  function removeAgentSubscription(subscriptionId: string): void {
    const subscription = agentSubscriptions.get(subscriptionId);
    if (!subscription) return;
    subscription.stream.unsubscribe();
    agentSubscriptions.delete(subscriptionId);
  }

  function sendAgentEvent(
    subscription: AgentSubscription,
    event: StreamEvent,
    seq: number,
    agui: AgentEvent[],
  ): void {
    if (agentSubscriptions.get(subscription.id) !== subscription) return;
    const ok = writeFrame(subscription.connection, {
      kind: "evt",
      subscriptionId: subscription.id,
      seq,
      topic: "agent.event",
      payload: { sessionId: subscription.sessionId, event, agui },
    });
    if (ok) return;
    // 投递失败（对端管道半死 / 背压超限）：先摘订阅，再抛错。
    //
    // 抛错是关键：session-events 的 deliverTo 只有在 deliver 抛错时才不会推进
    // lastDeliveredSeq。原先这里静默返回，host 会把「写进死 socket」算成已送达，
    // 水位虚高 —— 之后的订阅从那个水位续发，浏览器永远等不到首个 token，只有
    // 刷新（从磁盘重载 transcript）才看得见内容。
    removeAgentSubscription(subscription.id);
    throw new Error("agent event delivery failed");
  }

  function failLtm(
    state: ConnectionState,
    id: number,
    error: unknown,
    statsNotSupported = false,
  ): void {
    if (isLtmDisabledError(error)) {
      fail(state, id, "LTM_DISABLED", "Long-term memory is disabled");
      return;
    }
    if (isBusyError(error)) {
      fail(state, id, "LTM_BUSY", "Long-term memory is busy");
      return;
    }
    if (statsNotSupported && isStatsNotSupportedError(error)) {
      fail(state, id, "INTERNAL", "Memory stats are not supported by this backend");
      return;
    }
    fail(state, id, "INTERNAL", errorText(error));
  }

  function failMcp(state: ConnectionState, id: number, error: unknown): void {
    if (error instanceof McpServiceError) {
      fail(state, id, error.code, error.message);
      return;
    }
    if (isMcpAuthRequiredError(error)) {
      fail(state, id, "MCP_AUTH_REQUIRED", errorText(error));
      return;
    }
    fail(state, id, "INTERNAL", errorText(error));
  }

  function failBranch(state: ConnectionState, id: number, error: unknown): void {
    if (error instanceof SessionBranchError) {
      fail(state, id, error.code, error.message);
      return;
    }
    fail(state, id, "INTERNAL", errorText(error));
  }

  function failCustomProvider(state: ConnectionState, id: number, error: unknown): void {
    if (error instanceof CustomProviderError) {
      fail(state, id, error.code === "E_INVALID_PARAMS" ? "E_INVALID_PARAMS" : "INTERNAL", error.message);
      return;
    }
    fail(state, id, "INTERNAL", errorText(error));
  }

  function failAux(state: ConnectionState, id: number, error: unknown): void {
    if (error instanceof AuxModelError) {
      fail(state, id, error.code, error.message);
      return;
    }
    fail(state, id, "AUX_MODEL_FAILED", errorText(error));
  }

  /** `undefined` = not provided, `null` = clear, otherwise a validated selection. */
  function readAuxSelection(
    params: Record<string, unknown>,
    key: string,
  ): { provider: string; modelId: string } | null | undefined {
    const value = params[key];
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new AuxModelError("E_INVALID_PARAMS", `${key} must be an object or null`);
    }
    const record = value as Record<string, unknown>;
    if (typeof record.provider !== "string" || !record.provider.trim()) {
      throw new AuxModelError("E_INVALID_PARAMS", `${key}.provider must be a non-empty string`);
    }
    if (typeof record.modelId !== "string" || !record.modelId.trim()) {
      throw new AuxModelError("E_INVALID_PARAMS", `${key}.modelId must be a non-empty string`);
    }
    return { provider: record.provider, modelId: record.modelId };
  }

  function readMcpRef(params: Record<string, unknown>): { cwd?: string; serverId: string; scope?: "global" | "project" } | null {
    const serverId = readString(params, "serverId");
    if (!serverId) return null;
    const scope = params.scope;
    if (scope !== undefined && scope !== "global" && scope !== "project") return null;
    const cwd = readOptionalString(params, "cwd");
    return {
      serverId,
      ...(cwd ? { cwd } : {}),
      ...(scope ? { scope } : {}),
    };
  }

  function emitTopicSnapshot(topic: GlobalTopic): void {
    const targets = subscribersFor(topic);
    if (targets.length === 0) return;
    lastBroadcastAt.set(topic, Date.now());
    if (topic === "processes") {
      const payload: HostEventPayloads["processes.changed"] = {
        processes: listManagedProcesses(),
      };
      for (const subscription of targets) sendEvent(subscription, topic, payload);
      return;
    }
    if (topic === "subagents") {
      const payload: HostEventPayloads["subagents.changed"] = {
        agents: listSubagents(),
        pools: listSubagentPools(),
        ...(lastSubagentEvent ? { event: lastSubagentEvent } : {}),
        ...(pendingSubagentEvents.length > 0 ? { events: [...pendingSubagentEvents] } : {}),
      };
      pendingSubagentEvents = [];
      for (const subscription of targets) sendEvent(subscription, topic, payload);
      return;
    }
    if (topic === "fleet") {
      const payload: HostEventPayloads["fleet.changed"] = { agents: listHerdrAgents() };
      for (const subscription of targets) sendEvent(subscription, topic, payload);
      return;
    }
    if (topic === "agents") {
      const payload: HostEventPayloads["agents.changed"] = {
        sessions: [...getRpcSessionRegistry().keys()],
        activity: getSessionActivity(),
        usage: sessionUsages(),
        pools: listSubagentPools(),
      };
      for (const subscription of targets) sendEvent(subscription, topic, payload);
      return;
    }
    if (topic === "fabric") {
      // 只带时间戳：面板收到就重拉快照，视图模型不在两条通道里各算一份。
      const payload: HostEventPayloads["fabric.changed"] = { at: Date.now() };
      for (const subscription of targets) sendEvent(subscription, topic, payload);
      return;
    }
    const payload: HostEventPayloads["terminal.changed"] = {
      blocks: listTerminalBlocks(),
    };
    for (const subscription of targets) sendEvent(subscription, topic, payload);
  }

  function scheduleBroadcast(topic: GlobalTopic): void {
    if (listenersDetached || subscribersFor(topic).length === 0) return;
    if (broadcastTimers.has(topic)) return;
    const elapsed = Date.now() - (lastBroadcastAt.get(topic) ?? 0);
    const wait = Math.max(0, broadcastIntervalFor(topic) - elapsed);
    const timer = setTimeout(() => {
      broadcastTimers.delete(topic);
      if (closing) return;
      emitTopicSnapshot(topic);
    }, wait);
    timer.unref?.();
    broadcastTimers.set(topic, timer);
  }

  function clearBroadcastTimers(): void {
    for (const timer of broadcastTimers.values()) clearTimeout(timer);
    broadcastTimers.clear();
  }

  function closeConnection(state: ConnectionState, reason: string): void {
    if (state.closed) return;
    state.closed = true;
    if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    state.handshakeTimer = null;
    state.heartbeatTimer = null;
    sockets.delete(state);
    for (const [id, subscription] of subscriptions) {
      if (subscription.connection === state) subscriptions.delete(id);
    }
    for (const [id, subscription] of agentSubscriptions) {
      if (subscription.connection === state) removeAgentSubscription(id);
    }
    for (const [streamId, stream] of apiStreams) {
      if (stream.state === state) {
        stream.close();
        apiStreams.delete(streamId);
      }
    }
    try {
      state.socket.end();
    } catch {
      // Already gone.
    }
    if (state.handshaken) log(`connection closed (${reason})`);
  }

  function fail(state: ConnectionState, id: number | null, code: HostErrorCode, message: string, close = false): void {
    const error = hostError(code, message);
    if (id === null) {
      writeFrame(state, { kind: "hello_error", error });
    } else {
      writeFrame(state, { kind: "res", id, ok: false, error });
    }
    if (close) closeConnection(state, code);
  }

  function result(state: ConnectionState, id: number, value: unknown): void {
    writeFrame(state, { kind: "res", id, ok: true, result: value });
  }

  function respond<T>(
    state: ConnectionState,
    id: number,
    promise: Promise<T>,
    map: (value: T) => unknown,
  ): void {
    promise
      .then((value) => result(state, id, map(value)))
      .catch((error: unknown) => {
        fail(state, id, "INTERNAL", error instanceof Error ? error.message : String(error));
      });
  }

  function startHeartbeat(state: ConnectionState): void {
    state.lastPongAt = Date.now();
    state.heartbeatTimer = setInterval(() => {
      if (state.closed) return;
      if (Date.now() - state.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        log(`heartbeat timeout (pid=${state.socket.remotePort ?? "?"})`);
        state.socket.destroy();
        closeConnection(state, "heartbeat timeout");
        return;
      }
      state.pingNonce += 1;
      writeFrame(state, { kind: "ping", nonce: state.pingNonce });
    }, HEARTBEAT_INTERVAL_MS);
    state.heartbeatTimer.unref?.();
  }

  function handleHello(state: ConnectionState, frame: Extract<ClientFrame, { kind: "hello" }>): void {
    // 主版本相等即可连：严格相等意味着「任何一端升级都断联」，跨机场景不可接受。
    if (!protocolMajorsCompatible(frame.protocolVersion)) {
      fail(state, null, "E_PROTOCOL", `Protocol mismatch: host=${PROTOCOL_VERSION} client=${frame.protocolVersion}`, true);
      return;
    }
    if (!tokensMatch(frame.token, options.token)) {
      fail(state, null, "E_UNAUTHORIZED", "Invalid launch token", true);
      return;
    }
    state.handshaken = true;
    handshaked += 1;
    state.features = negotiateCapabilities(frame.features, FABRIC_FEATURES) as FabricFeature[];
    if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
    state.handshakeTimer = null;
    writeFrame(state, {
      kind: "hello_ok",
      protocolVersion: PROTOCOL_VERSION,
      hostPid: process.pid,
      startedAt,
      features: state.features,
    });
    startHeartbeat(state);
    log(`client connected (pid=${frame.client.pid}, role=${frame.client.role})`);
  }

  function registerSubscription(
    state: ConnectionState,
    id: number,
    params: Record<string, unknown>,
  ): void {
    const rawTopics = params.topics;
    if (!Array.isArray(rawTopics) || rawTopics.length === 0) {
      fail(state, id, "E_INVALID_PARAMS", "topics must be a non-empty array");
      return;
    }
    const topics = new Set<GlobalTopic>();
    for (const value of rawTopics) {
      if (typeof value !== "string" || !GLOBAL_TOPICS.includes(value as GlobalTopic)) {
        fail(state, id, "E_INVALID_PARAMS", `Unknown topic: ${String(value)}`);
        return;
      }
      topics.add(value as GlobalTopic);
    }

    const subscription: Subscription = {
      id: randomUUID(),
      connection: state,
      topics,
      seq: 0,
    };
    subscriptions.set(subscription.id, subscription);
    result(state, id, { subscriptionId: subscription.id });
    // Initial snapshot after the response so the client can map the id first.
    for (const topic of topics) emitTopicSnapshotTo(subscription, topic);
  }

  function emitTopicSnapshotTo(subscription: Subscription, topic: GlobalTopic): void {
    if (topic === "processes") {
      sendEvent(subscription, topic, { processes: listManagedProcesses() });
      return;
    }
    if (topic === "subagents") {
      sendEvent(subscription, topic, {
        agents: listSubagents(),
        ...(lastSubagentEvent ? { event: lastSubagentEvent } : {}),
      });
      return;
    }
    if (topic === "fleet") {
      sendEvent(subscription, topic, { agents: listHerdrAgents() });
      return;
    }
    if (topic === "agents") {
      /* 快照必须与广播同形：少一个 activity，刚打开的面板就要等到下一次
         start/stop 才知道主 Agent 在干什么（也就是永远不知道）。 */
      sendEvent(subscription, topic, {
        sessions: [...getRpcSessionRegistry().keys()],
        activity: getSessionActivity(),
        usage: sessionUsages(),
      });
      return;
    }
    sendEvent(subscription, topic, { blocks: listTerminalBlocks() });
  }

  /**
   * 跑一条外壳层 `/api/**` 请求（P1-4）。
   *
   * 普通响应整体读进内存（JSON/图片，最大 32MB 上传、10MB 预览）；
   * `text/event-stream` 走流式：先回 `res` 给出 `streamId`，随后用
   * `api.stream.chunk` / `api.stream.end` 事件推（客户端按 subscriptionId 归位）。
   */
  async function handleApiRequest(
    state: ConnectionState,
    id: number,
    params: Record<string, unknown>,
  ): Promise<void> {
    const method = readString(params, "method");
    const url = readString(params, "url");
    if (!method || !url) {
      fail(state, id, "E_INVALID_PARAMS", "method and url are required");
      return;
    }

    const rawHeaders = isRecord(params.headers) ? params.headers : undefined;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders ?? {})) {
      if (typeof value === "string") headers[key] = value;
    }

    const bodyBase64 = typeof params.bodyBase64 === "string" ? params.bodyBase64 : null;
    const body =
      bodyBase64 !== null ? Buffer.from(bodyBase64, "base64") : method === "GET" || method === "HEAD" ? undefined : null;

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await dispatchApiRequest(buildApiRequest({ method, url, headers, body }));
      if (process.env.PIFORGE_DEBUG_API === "1") {
        const cost = Date.now() - startedAt;
        if (cost >= 5) log(`[api] ${method} ${new URL(url).pathname} ${cost}ms`);
      }
    } catch (error) {
      fail(state, id, "INTERNAL", error instanceof Error ? error.message : String(error));
      return;
    }

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    const streaming = response.body !== null && (responseHeaders["content-type"] ?? "").includes("text/event-stream");
    if (!streaming) {
      const buffer = response.body ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
      result(state, id, {
        status: response.status,
        headers: responseHeaders,
        bodyBase64: buffer.toString("base64"),
        // `PIFORGE_HEAP_PROBE=1`：把 Host 当前 heap 一起回报，
        // 供 scripts/audit-route-heap.mjs 归档"每条路由首载把多少字节变成常驻"。
        ...(process.env.PIFORGE_HEAP_PROBE === "1"
          ? {
              // 先强制 GC 再读：这样 heapUsed 是"被保留下来的常驻字节"，
              // 不含本次请求的临时分配（否则每条路由都 +几 MB 假增量）。
              // 需要宿主以 `node --expose-gc` 启动（audit-route-heap.mjs 会这么起）。
              hostHeapUsed: (() => {
                // @types/node 已声明 `gc?: GCFunction`（--expose-gc 才存在）。
                const gc = globalThis.gc;
                if (typeof gc === "function") {
                  try {
                    gc();
                  } catch {
                    // 忽略：没有 --expose-gc 时退化为普通读取
                  }
                }
                return process.memoryUsage().heapUsed;
              })(),
            }
          : {}),
      });
      return;
    }

    const streamId = `api-stream-${randomUUID()}`;
    const reader = response.body!.getReader();
    let seq = 0;
    apiStreams.set(streamId, {
      state,
      close: () => {
        void reader.cancel().catch(() => {});
      },
    });

    // 先回 res：客户端拿到 streamId 后才能把后续块归位。
    result(state, id, { status: response.status, headers: responseHeaders, streamId });

    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          seq += 1;
          const ok = writeFrame(state, {
            kind: "evt",
            subscriptionId: streamId,
            seq,
            topic: "api.stream.chunk",
            payload: { chunkBase64: Buffer.from(value).toString("base64") },
          });
          if (!ok) break;
        }
      } catch {
        // 上游流中断（Host 关停 / 路由抛错）：结束帧仍然要发，让客户端释句柄。
      } finally {
        seq += 1;
        writeFrame(state, {
          kind: "evt",
          subscriptionId: streamId,
          seq,
          topic: "api.stream.end",
          payload: {},
        });
        apiStreams.delete(streamId);
      }
    })();
  }

  function handleRequest(state: ConnectionState, frame: Extract<ClientFrame, { kind: "req" }>): void {
    requests += 1;
    const params = frame.params;

    switch (frame.method) {
      case "host.health": {
        result(state, frame.id, health());
        return;
      }
      case "host.shutdown": {
        const drainMs = params.drainMs;
        if (drainMs !== undefined && (typeof drainMs !== "number" || !Number.isFinite(drainMs) || drainMs < 0 || drainMs > 60_000)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "drainMs must be a number between 0 and 60000");
          return;
        }
        const stoppedProcesses = listManagedProcesses().filter((entry) => entry.status === "running").length;
        const closedSessions = listRpcSessions().length;
        result(state, frame.id, { closedSessions, stoppedProcesses });
        log(`shutdown requested over RPC (drainMs=${drainMs ?? 0})`);
        setTimeout(() => {
          void close();
        }, 25);
        return;
      }
      case "host.subscribe": {
        registerSubscription(state, frame.id, params);
        return;
      }
      case "host.transport": {
        result(state, frame.id, wsServer.info());
        return;
      }
      case "fabric.snapshot": {
        const fabric = getFabric();
        result(state, frame.id, { ...fabric.snapshot(), rows: fabric.peerRows() });
        return;
      }
      case "fabric.pair": {
        const nodeId = readString(params, "nodeId");
        const publicKey = readString(params, "publicKey");
        const name = readString(params, "name");
        const address = readString(params, "address");
        if (!nodeId || !publicKey || !name || !address) {
          fail(state, frame.id, "E_INVALID_PARAMS", "nodeId, publicKey, name and address are required");
          return;
        }
        const port = params.port;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
          fail(state, frame.id, "E_INVALID_PARAMS", "port must be an integer in 1..65535");
          return;
        }
        const grants = params.grants;
        if (
          grants !== "read-only" &&
          grants !== "workspace-rw" &&
          grants !== "workspace-rw+bash"
        ) {
          fail(state, frame.id, "E_INVALID_PARAMS", "grants must be read-only | workspace-rw | workspace-rw+bash");
          return;
        }
        const outcome = getFabric().pair({
          nodeId,
          publicKey,
          name,
          address,
          port,
          grants,
          sas: typeof params.sas === "string" ? params.sas : undefined,
        });
        if (outcome.ok === false) {
          fail(state, frame.id, "E_INVALID_PARAMS", `${outcome.code}: ${outcome.reason}`);
          return;
        }
        result(state, frame.id, { peer: outcome.peer, sas: outcome.sas });
        return;
      }
      case "fabric.unpair": {
        const nodeId = readString(params, "nodeId");
        if (!nodeId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "nodeId is required");
          return;
        }
        result(state, frame.id, { removed: getFabric().unpair(nodeId) });
        return;
      }
      case "fabric.discover": {
        const wantNode = readString(params, "wantNode");
        if (!wantNode) {
          fail(state, frame.id, "E_INVALID_PARAMS", "wantNode is required");
          return;
        }
        void getFabric()
          .discover(wantNode)
          .then((found) => result(state, frame.id, { address: found }))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.scan": {
        // 局域网扫描：force=true 跳过后端 5 秒缓存（面板手点刷新时用）。
        void getFabric()
          .nearby(params.force === true)
          .then((devices) => result(state, frame.id, { devices }))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.setDiscoverable": {
        result(state, frame.id, { discoverable: getFabric().setDiscoverable(params.enabled === true) });
        return;
      }
      case "fabric.setDiscoveryTargets": {
        // 跨网发现目标：字段可能是数组也可能是逗号/换行串，清洗在服务里做一次。
        result(state, frame.id, { targets: getFabric().setDiscoveryTargets(params.targets) });
        return;
      }
      case "fabric.pairNearby": {
        const nodeId = readString(params, "nodeId");
        if (!nodeId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "nodeId is required");
          return;
        }
        void getFabric()
          .requestPairNearby(nodeId, readString(params, "name") || undefined)
          .then((outcome) => {
            if (outcome.ok) result(state, frame.id, { nodeId: outcome.nodeId, sas: outcome.sas });
            else fail(state, frame.id, outcome.code as HostErrorCode, outcome.reason);
          })
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.dispatch": {
        const prompt = readString(params, "prompt");
        if (!prompt) {
          fail(state, frame.id, "E_INVALID_PARAMS", "prompt is required");
          return;
        }
        const estimatedMs = params.estimatedMs;
        if (typeof estimatedMs !== "number" || !Number.isFinite(estimatedMs) || estimatedMs < 0) {
          fail(state, frame.id, "E_INVALID_PARAMS", "estimatedMs must be a non-negative number");
          return;
        }
        const deadlineClass = params.deadlineClass;
        if (deadlineClass !== "quick" && deadlineClass !== "build" && deadlineClass !== "long") {
          fail(state, frame.id, "E_INVALID_PARAMS", "deadlineClass must be quick | build | long");
          return;
        }
        const labels = Array.isArray(params.labels)
          ? params.labels.filter((item): item is string => typeof item === "string")
          : [];
        void getFabric()
          .dispatch({
            prompt,
            estimatedMs,
            deadlineClass,
            labels,
            workspaceHint: typeof params.workspaceHint === "string" ? params.workspaceHint : "",
            // 钉住的机器：人给的选择优先于打分，忙也排队。
            pin: readString(params, "pin") || null,
            // 默认保留续跑会话：复杂任务要能接着追问，而不是每轮从零开始。
            continuable: params.continuable !== false,
          })
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.followup": {
        const prompt = readString(params, "prompt");
        if (!prompt) {
          fail(state, frame.id, "E_INVALID_PARAMS", "prompt is required");
          return;
        }
        const sessionId = readString(params, "sessionId");
        const taskId = readString(params, "taskId");
        if (!sessionId && !taskId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId or taskId is required");
          return;
        }
        const deadlineClass = params.deadlineClass;
        if (
          deadlineClass !== undefined &&
          deadlineClass !== "quick" &&
          deadlineClass !== "build" &&
          deadlineClass !== "long"
        ) {
          fail(state, frame.id, "E_INVALID_PARAMS", "deadlineClass must be quick | build | long");
          return;
        }
        void getFabric()
          .followup({
            ...(sessionId ? { sessionId } : {}),
            ...(taskId ? { taskId } : {}),
            prompt,
            ...(typeof deadlineClass === "string"
              ? { deadlineClass: deadlineClass as "quick" | "build" | "long" }
              : {}),
          })
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.closeSession": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        void getFabric()
          .closeSession(sessionId)
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.cancelInbound": {
        const taskId = readString(params, "taskId");
        if (!taskId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "taskId is required");
          return;
        }
        result(state, frame.id, getFabric().cancelInbound(taskId));
        return;
      }
      case "fabric.pending": {
        result(state, frame.id, getFabric().pendingRequests());
        return;
      }
      case "fabric.requestPair": {
        const address = readString(params, "address");
        if (!address) {
          fail(state, frame.id, "E_INVALID_PARAMS", "address is required");
          return;
        }
        const port = params.port;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
          fail(state, frame.id, "E_INVALID_PARAMS", "port must be an integer in 1..65535");
          return;
        }
        void getFabric()
          .requestPairing({
            address,
            port,
            name: typeof params.name === "string" ? params.name : undefined,
          })
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.confirmPair": {
        const nodeId = readString(params, "nodeId");
        if (!nodeId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "nodeId is required");
          return;
        }
        const grants = params.grants;
        const grantsOk =
          grants === undefined ||
          grants === "read-only" ||
          grants === "workspace-rw" ||
          grants === "workspace-rw+bash";
        if (!grantsOk) {
          fail(state, frame.id, "E_INVALID_PARAMS", "grants must be read-only | workspace-rw | workspace-rw+bash");
          return;
        }
        result(
          state,
          frame.id,
          getFabric().confirmPairRequest(
            nodeId,
            params.accept !== false,
            grants === undefined ? "workspace-rw" : grants,
            typeof params.name === "string" ? params.name : undefined,
          ),
        );
        return;
      }
      case "fabric.resolvePair": {
        void getFabric()
          .resolveOutboundPairings()
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.applyDiff": {
        const taskId = readString(params, "taskId");
        if (!taskId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "taskId is required");
          return;
        }
        void getFabric()
          .applyDiff({
            taskId,
            ...(typeof params.repo === "string" ? { repo: params.repo } : {}),
            ...(typeof params.dryRun === "boolean" ? { dryRun: params.dryRun } : {}),
          })
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.reconcile": {
        void getFabric()
          .reconcile()
          .then((report) => result(state, frame.id, report))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "fabric.diff": {
        const taskId = readString(params, "taskId");
        if (!taskId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "taskId is required");
          return;
        }
        const diff = getFabric().diffFor(taskId);
        if (!diff) {
          fail(state, frame.id, "E_INVALID_PARAMS", "no diff recorded for this task");
          return;
        }
        result(state, frame.id, diff);
        return;
      }
      case "fabric.sweep": {
        // sweep 现在会顺带回收续跑会话（异步），不能再同步塞进 result。
        void getFabric()
          .sweep()
          .then((outcome) => result(state, frame.id, outcome))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "plugins.list": {
        result(state, frame.id, { plugins: listPlugins(), transport: wsServer.info() });
        return;
      }
      case "plugins.setEnabled": {
        const id = readString(params, "id");
        if (!id || typeof params.enabled !== "boolean") {
          fail(state, frame.id, "E_INVALID_PARAMS", "id and enabled are required");
          return;
        }
        void setPluginEnabled(id, params.enabled)
          .then((plugin) => {
            requestSessionResourceReload();
            wsServer.publish("plugins.changed", { plugin });
            result(state, frame.id, { plugin });
          })
          .catch((error: unknown) => {
            fail(state, frame.id, error instanceof PluginManagerError ? "E_INVALID_PARAMS" : "INTERNAL", errorText(error));
          });
        return;
      }
      case "orchestrator.spawn": {
        const input = params as unknown as Parameters<typeof spawnOrchestratorTask>[0];
        void spawnOrchestratorTask(input)
          .then((task) => {
            requestSessionResourceReload();
            result(state, frame.id, { task });
          })
          .catch((error: unknown) => {
            const message = errorText(error);
            if (error instanceof OrchestratorError && error.code === "E_LIMIT") {
              fail(state, frame.id, "E_BACKPRESSURE", message);
            } else {
              fail(state, frame.id, "INTERNAL", message);
            }
          });
        return;
      }
      case "orchestrator.list": {
        result(state, frame.id, { tasks: listOrchestratorTasks() });
        return;
      }
      case "orchestrator.stop": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        void stopOrchestratorTask(id).then((ok) => result(state, frame.id, { ok }));
        return;
      }
      case "orchestrator.merge": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        void mergeBackOrchestratorTask(id)
          .then((merge) => result(state, frame.id, { merge }))
          .catch((error: unknown) => {
            const message = errorText(error);
            if (!(error instanceof OrchestratorError)) {
              fail(state, frame.id, "INTERNAL", message);
              return;
            }
            // 合并失败的原因决定了用户下一步动作：脏工作区要提交、冲突要手动解、
            // 还在跑要等。别一律降级成 INTERNAL 让界面只剩一句英文。
            const code =
              error.code === "E_NOT_FINISHED" ? "E_BACKPRESSURE"
              : error.code === "E_DIRTY_TREE" ? "WORKTREE_DIRTY"
              : error.code === "E_CONFLICT" ? "MERGE_CONFLICT"
              : error.code === "E_NOT_GIT" ? "NOT_GIT_REPOSITORY"
              : error.code === "E_DETACHED" ? "INVALID_BRANCH"
              : error.code === "E_INVALID_PARAMS" || error.code === "E_NOTHING_TO_MERGE" ? "E_INVALID_PARAMS"
              : "INTERNAL";
            fail(state, frame.id, code, message);
          });
        return;
      }
      case "plugins.reload": {
        void initPlugins({
          wsUrl: wsServer.info().wsUrl,
          token: options.token,
        })
          .then((plugins) => {
            requestSessionResourceReload();
            wsServer.publish("plugins.changed", { plugins });
            result(state, frame.id, { plugins });
          })
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "models.providers.list": {
        try {
          result(state, frame.id, { providers: listCustomProviders() });
        } catch (error) {
          failCustomProvider(state, frame.id, error);
        }
        return;
      }
      case "models.providers.save": {
        try {
          const input = params as unknown as Parameters<typeof saveCustomProvider>[0];
          const provider = saveCustomProvider(input);
          invalidateAuxRuntime();
          requestSessionResourceReload();
          wsServer.publish("models.providers.changed", { provider });
          result(state, frame.id, { provider });
        } catch (error) {
          failCustomProvider(state, frame.id, error);
        }
        return;
      }
      case "models.providers.remove": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        try {
          removeCustomProvider(id);
          invalidateAuxRuntime();
          requestSessionResourceReload();
          wsServer.publish("models.providers.changed", { removed: id });
          result(state, frame.id, { ok: true });
        } catch (error) {
          failCustomProvider(state, frame.id, error);
        }
        return;
      }
      case "host.unsubscribe": {
        const subscriptionId = readString(params, "subscriptionId");
        if (!subscriptionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "subscriptionId is required");
          return;
        }
        subscriptions.delete(subscriptionId);
        result(state, frame.id, { ok: true });
        return;
      }
      case "processes.list": {
        result(state, frame.id, { processes: listManagedProcesses() });
        return;
      }
      case "processes.start": {
        const cwd = readString(params, "cwd");
        const command = readString(params, "command");
        if (!cwd || !command) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd and command are required");
          return;
        }
        const owner = params.owner;
        if (owner !== undefined && owner !== "agent" && owner !== "user") {
          fail(state, frame.id, "E_INVALID_PARAMS", "owner must be 'agent' or 'user'");
          return;
        }
        const name = readOptionalString(params, "name");
        try {
          const process = startManagedProcess({
            cwd,
            command,
            ...(name ? { name } : {}),
            ...(owner ? { owner } : {}),
          });
          result(state, frame.id, { process });
        } catch (error) {
          fail(state, frame.id, "E_INVALID_PARAMS", error instanceof Error ? error.message : String(error));
        }
        return;
      }
      case "processes.stop": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        respond(state, frame.id, stopManagedProcess(id), (ok) => ({ ok }));
        return;
      }
      case "processes.forceStop": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        respond(state, frame.id, forceStopManagedProcess(id), (ok) => ({ ok }));
        return;
      }
      case "processes.restart": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        respond(state, frame.id, restartManagedProcess(id), (process) => ({ process }));
        return;
      }
      case "processes.remove": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        respond(state, frame.id, removeManagedProcessEntry(id), (ok) => ({ ok }));
        return;
      }
      case "processes.stdin": {
        const id = readString(params, "id");
        const input = readOptionalString(params, "input");
        if (!id || input === undefined) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id and input are required");
          return;
        }
        result(state, frame.id, { ok: sendManagedProcessInput(id, input) });
        return;
      }
      case "terminal.list": {
        result(state, frame.id, { blocks: listTerminalBlocks() });
        return;
      }
      case "terminal.clear": {
        clearTerminalLog();
        result(state, frame.id, { ok: true });
        return;
      }
      case "terminal.shellStart": {
        const id = readString(params, "id");
        const command = readString(params, "command");
        if (!id || !command) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id and command are required");
          return;
        }
        const cwdParam = params.cwd;
        if (cwdParam !== undefined && cwdParam !== null && typeof cwdParam !== "string") {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd must be a string or null");
          return;
        }
        startShellBlock({
          id,
          command,
          cwd: typeof cwdParam === "string" ? cwdParam : null,
        });
        result(state, frame.id, { ok: true });
        return;
      }
      case "terminal.shellUpdate": {
        const id = readString(params, "id");
        const text = readOptionalString(params, "text");
        if (!id || text === undefined) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id and text are required");
          return;
        }
        setShellOutput(id, text);
        result(state, frame.id, { ok: true });
        return;
      }
      case "terminal.shellFinish": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        const status = params.status;
        if (status !== undefined && status !== "running" && status !== "ok" && status !== "error") {
          fail(state, frame.id, "E_INVALID_PARAMS", "status must be running | ok | error");
          return;
        }
        const text = readOptionalString(params, "text");
        const block = finishShellBlock({
          id,
          ...(text !== undefined ? { text } : {}),
          ...(status !== undefined ? { status } : {}),
        });
        result(state, frame.id, { ok: block !== null });
        return;
      }

      // ---------------------------------------------------------------------
      // Agent sessions
      // ---------------------------------------------------------------------
      case "agent.create": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        addAllowedRoot(cwd);
        const command = params.command;
        if (!isRecord(command)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "command must be an object");
          return;
        }
        const commandError = validateAgentCommand(command);
        if (commandError) {
          fail(state, frame.id, "E_INVALID_PARAMS", commandError);
          return;
        }
        const agentMode = isAgentMode(params.agentMode) ? params.agentMode : undefined;
        const toolPreset = isToolPreset(params.toolPreset) ? params.toolPreset : undefined;
        const toolNames = Array.isArray(params.toolNames) && params.toolNames.every((name) => typeof name === "string")
          ? (params.toolNames as string[])
          : undefined;
        const provider = typeof params.provider === "string" ? params.provider : undefined;
        const modelId = typeof params.modelId === "string" ? params.modelId : undefined;
        const thinkingLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined;
        const tempKey = `__new__${Date.now()}__${Math.random().toString(36).slice(2, 8)}`;

        void (async () => {
          const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
            toolNames,
            agentMode,
            toolPreset,
          });
          /**
           * 会话 id 先回，后面三步随后补：冷启动时「SDK import + 扩展 reload +
           * MCP 握手 + 两次 send」全挡在 result 前面，用户只能干等一个没有任何
           * 进度的白屏。顺序仍然是 model → thinking → prompt（prompt 必须用对
           * 模型），只是不再等它们跑完才告诉前端 id —— 前端拿到 id 立刻能订阅
           * SSE、拉黑板、渲染等待态。
           */
          result(state, frame.id, { sessionId: realSessionId });
          // Fire-and-forget: a run may open an extension dialog, and the
          // renderer only learns the session id from this response.
          void (async () => {
            if (provider && modelId) {
              await session.send({ type: "set_model", provider, modelId });
            }
            if (thinkingLevel) {
              await session.send({ type: "set_thinking_level", level: thinkingLevel });
            }
            await session.send(command);
          })().catch((error: unknown) => {
            session.reportError(errorText(error));
          });
        })().catch((error: unknown) => {
          fail(state, frame.id, "AGENT_START_FAILED", errorText(error));
        });
        return;
      }
      /**
       * 预留一个空会话：只建会话、不派发 prompt。
       *
       * 用途是「新标签页切到协作」——黑板、事件流、派活全都按 sessionId 索引，
       * 而新标签在第一条消息之前还没有 id。这里把 id 提前要到手，后续所有路径
       * （/api/agent/[id]、board events、fleet）都不用再区分「有没有会话」。
       * 冷启动成本照付，但由前端决定何时付、并且是可以画等待态的。
       */
      case "session.reserve": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        addAllowedRoot(cwd);
        const reserveKey = `__reserve__${Date.now()}__${Math.random().toString(36).slice(2, 8)}`;
        void startRpcSession(reserveKey, "", cwd)
          .then(({ session, realSessionId }) => {
            /**
             * 连文件路径一起回：前端要拿它拼一个 SessionInfo 去「认领」新标签页。
             * 空会话还没有可读的 jsonl 元数据，走 /api/sessions 列表可能还读不到，
             * 所以由真正建它的这一侧直接给出路径最稳。
             */
            const inner = session.inner as unknown as {
              sessionManager?: { getSessionFile?: () => string | undefined };
            };
            const sessionFile = inner.sessionManager?.getSessionFile?.() ?? null;
            result(state, frame.id, { sessionId: realSessionId, cwd, sessionFile });
          })
          .catch((error: unknown) => fail(state, frame.id, "AGENT_START_FAILED", errorText(error)));
        return;
      }
      case "agent.ensure": {
        const sessionId = readString(params, "sessionId");
        const filePath = readString(params, "filePath");
        const cwd = readString(params, "cwd");
        if (!sessionId || !filePath || !cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId, filePath and cwd are required");
          return;
        }
        addAllowedRoot(cwd);
        const agentMode = isAgentMode(params.agentMode) ? params.agentMode : undefined;
        const toolPreset = isToolPreset(params.toolPreset) ? params.toolPreset : undefined;
        const toolNames = Array.isArray(params.toolNames) && params.toolNames.every((name) => typeof name === "string")
          ? (params.toolNames as string[])
          : undefined;
        void startRpcSession(sessionId, filePath, cwd, { toolNames, agentMode, toolPreset })
          .then(({ session, realSessionId }) => {
            result(state, frame.id, { sessionId: realSessionId, live: session.isAlive() });
          })
          .catch((error: unknown) => {
            fail(state, frame.id, "AGENT_START_FAILED", errorText(error));
          });
        return;
      }
      case "agent.intervene": {
        // 人工介入（HITL）：注入一条指令到既有队列，并立刻重置看门狗告警。
        // 全程复用 steer / prompt / follow-up 队列，没有任何新增的模型直连。
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const actionType = params.actionType;
        if (!isInterventionAction(actionType)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "actionType must be 'skip' | 'ask' | 'ask_brief'");
          return;
        }
        // 介入回执 / 拒绝原因由 Host 出句，语言跟随后台请求（缺省 zh-CN）。
        setWatchdogLocale(params.locale);
        const session = getRpcSession(sessionId);
        if (!session?.isAlive()) {
          fail(state, frame.id, "SESSION_NOT_FOUND", "Session not running");
          return;
        }
        // 只做「同步受理 + 立刻回执」：守卫 / 拼文案 / 重置看门狗都是纯逻辑，
        // 投递本身可能等到当前工具跑完才落地，UI 不该陪着等（否则按钮会「转很久」）。
        const accepted = acceptIntervention({ sessionId, actionType });
        if (accepted.ok && shouldInterruptTool(actionType, accepted.task?.tools)) {
          // 「强制跳过」+ 工具已跑过阈值才真打断；短命令打断只会白丢结果。
          try {
            session.abortCurrentTool?.();
          } catch {
            /* 打断失败不影响后面的投递 */
          }
        }
        result(state, frame.id, accepted);
        if (accepted.ok) {
          void session.deliverIntervention(accepted.message).catch((error: unknown) => {
            console.error("intervention delivery failed:", errorText(error));
          });
        }
        return;
      }
      case "agent.command": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const command = params.command;
        if (!isRecord(command)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "command must be an object");
          return;
        }
        const commandError = validateAgentCommand(command);
        if (commandError) {
          fail(state, frame.id, "E_INVALID_PARAMS", commandError);
          return;
        }
        const session = getRpcSession(sessionId);
        if (!session?.isAlive()) {
          /**
           * 冷启动窗口（ensure 正在跑）：prompt / follow_up 先入队并立刻回执，
           * 会话一热就投。派发不等冷启动，这是「发出去了」能到 100ms 的唯一办法。
           */
          const deferrable = command.type === "prompt" || command.type === "follow_up";
          if (deferrable && queueDuringStart(sessionId, command)) {
            /* 与 HTTP 冷路径同一个措辞：这是「已投递给正在启动的会话」，
               不是「排进 follow-up 队列」—— 后者前端会撤掉气泡等队列条。 */
            result(state, frame.id, { dispatched: true, cold: true });
            return;
          }
          fail(state, frame.id, "SESSION_NOT_FOUND", "Session not running");
          return;
        }
        respond(state, frame.id, session.send(command), (data) => ({ data }));
        return;
      }
      case "agent.state": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const session = getRpcSession(sessionId);
        if (!session?.isAlive()) {
          result(state, frame.id, { running: false });
          return;
        }
        if (params.peek === true) {
          result(state, frame.id, { running: true, state: session.peekState() });
          return;
        }
        respond(state, frame.id, session.send({ type: "get_state" }), (data) => ({
          running: true,
          state: data,
        }));
        return;
      }
      case "agent.keepAlive": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const session = getRpcSession(sessionId);
        session?.keepAlive();
        // 顺带回传流的两条水位：客户端拿它和自己「真正收到的最后一条」对比，
        // 就能发现订阅其实已被 host 摘掉（或水位虚高）并就地重建。心跳是本机
        // IPC，多两个数字不增加成本。
        const stream = getSessionStreamState(sessionId);
        result(state, frame.id, {
          ok: true,
          streamSeq: stream?.seq ?? 0,
          lastDeliveredSeq: stream?.lastDeliveredSeq ?? 0,
          running: Boolean(session?.inner.isStreaming),
        });
        return;
      }
      case "agent.destroy": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        void (getRpcSession(sessionId)?.destroy() ?? Promise.resolve())
          .then(() => {
            forgetSessionBrowserPermissions(sessionId);
            result(state, frame.id, { ok: true });
          })
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "agent.subscribe": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const fromSeq = params.fromSeq;
        if (fromSeq !== undefined && (typeof fromSeq !== "number" || !Number.isFinite(fromSeq) || fromSeq < 0)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "fromSeq must be a non-negative number");
          return;
        }
        const session = getRpcSession(sessionId);
        if (!session?.isAlive()) {
          fail(state, frame.id, "SESSION_NOT_FOUND", "Session not running");
          return;
        }
        const subscriptionId = randomUUID();
        let subscription: AgentSubscription | null = null;
        const stream = subscribeSessionStream(
          sessionId,
          typeof fromSeq === "number" ? fromSeq : undefined,
          (event, seq, agui) => {
            if (subscription) sendAgentEvent(subscription, event, seq, agui);
          },
        );
        if (!stream) {
          fail(state, frame.id, "SESSION_NOT_FOUND", "Session event stream not attached");
          return;
        }
        subscription = { id: subscriptionId, sessionId, connection: state, stream };
        agentSubscriptions.set(subscriptionId, subscription);
        result(state, frame.id, {
          subscriptionId,
          lastSeq: stream.lastSeq,
          running: Boolean(session.inner.isStreaming),
        });
        if (agentSubscriptions.has(subscriptionId)) stream.activate();
        return;
      }
      case "agent.unsubscribe": {
        const subscriptionId = readString(params, "subscriptionId");
        if (!subscriptionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "subscriptionId is required");
          return;
        }
        removeAgentSubscription(subscriptionId);
        result(state, frame.id, { ok: true });
        return;
      }
      case "agent.reloadResources": {
        const cwd = readOptionalString(params, "cwd");
        requestSessionResourceReload(cwd);
        result(state, frame.id, { reloaded: listRpcSessions().length });
        return;
      }
      case "agent.updateCodemode": {
        if (typeof params.enabled !== "boolean") {
          fail(state, frame.id, "E_INVALID_PARAMS", "enabled must be a boolean");
          return;
        }
        const mode = params.mode;
        if (mode !== undefined && !isCodemodeMode(mode)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "mode must be on | only");
          return;
        }
        const maxWorkers = params.maxWorkers;
        if (maxWorkers !== undefined && !isCodemodeMaxWorkers(maxWorkers)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "maxWorkers must be an integer between 1 and 8");
          return;
        }
        updateSessionCodemode(params.enabled, mode);
        // 池大小是进程级全局（SDK 每条脚本重读 env），改完从下一条脚本起生效。
        if (maxWorkers !== undefined) {
          console.log(`[agent-host] ${formatCodemodeWorkerPoolLine(applyCodemodeWorkerPool({ setting: maxWorkers }))}`);
        }
        result(state, frame.id, { updated: listRpcSessions().length });
        return;
      }

      // ---------------------------------------------------------------------
      // MCP management: all connections and OAuth stay in this process.
      // ---------------------------------------------------------------------
      case "mcp.callTool": {
        const serverId = readString(params, "serverId");
        const name = readString(params, "name");
        if (!serverId || !name) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId and name are required");
          return;
        }
        const toolArgs = isRecord(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
        void callMcpTool({
          serverId,
          name,
          arguments: toolArgs,
          ...(readOptionalString(params, "cwd") ? { cwd: readOptionalString(params, "cwd") as string } : {}),
        })
          .then((response) => {
            result(state, frame.id, response);
          })
          .catch((error: unknown) => {
            fail(state, frame.id, "MCP_TOOL_FAILED", errorText(error));
          });
        return;
      }
      case "mcp.probe": {
        const serverId = readOptionalString(params, "serverId");
        const connection = params.connection;
        if (serverId !== undefined && (typeof serverId !== "string" || !serverId.trim())) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId must be a non-empty string");
          return;
        }
        if (!serverId && (!connection || typeof connection !== "object" || Array.isArray(connection))) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId or connection is required");
          return;
        }
        const scope = params.scope;
        if (scope !== undefined && scope !== "global" && scope !== "project") {
          fail(state, frame.id, "E_INVALID_PARAMS", "scope must be 'global' or 'project'");
          return;
        }
        void probeMcpServer({
          ...(readOptionalString(params, "cwd") ? { cwd: readOptionalString(params, "cwd") } : {}),
          ...(serverId ? { serverId, scope } : {}),
          ...(connection ? { connection: connection as McpConnectionConfig } : {}),
        })
          .then((report) => result(state, frame.id, report))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.resources": {
        const ref = readMcpRef(params);
        if (!ref) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId is required");
          return;
        }
        void listMcpResources(ref)
          .then((resources) => result(state, frame.id, resources))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.readResource": {
        const ref = readMcpRef(params);
        const uri = readString(params, "uri");
        if (!ref || !uri) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId and uri are required");
          return;
        }
        void readMcpResource({ ...ref, uri })
          .then((resource) => result(state, frame.id, resource))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.authStatus": {
        const ref = readMcpRef(params);
        if (!ref) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId is required");
          return;
        }
        void Promise.resolve()
          .then(() => mcpAuthStatus(ref))
          .then((auth) => result(state, frame.id, auth))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.login": {
        const ref = readMcpRef(params);
        if (!ref) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId is required");
          return;
        }
        void loginMcpServer(ref)
          .then((login) => result(state, frame.id, login))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.cancelLogin": {
        const loginId = readString(params, "loginId");
        if (!loginId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "loginId is required");
          return;
        }
        void cancelMcpLogin(loginId)
          .then((ok) => result(state, frame.id, { ok }))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.loginStatus": {
        const loginId = readString(params, "loginId");
        if (!loginId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "loginId is required");
          return;
        }
        result(state, frame.id, { login: getLoginStatus(loginId) });
        return;
      }
      case "mcp.logout": {
        const ref = readMcpRef(params);
        if (!ref) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId is required");
          return;
        }
        void logoutMcpServer(ref)
          .then((ok) => result(state, frame.id, { ok }))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }
      case "mcp.refreshAuth": {
        const ref = readMcpRef(params);
        if (!ref) {
          fail(state, frame.id, "E_INVALID_PARAMS", "serverId is required");
          return;
        }
        void refreshMcpAuth(ref)
          .then((auth) => result(state, frame.id, auth))
          .catch((error: unknown) => failMcp(state, frame.id, error));
        return;
      }

      // ---------------------------------------------------------------------
      // Auxiliary models: image generation and structured decisions.
      // ---------------------------------------------------------------------
      case "models.auxCatalogue": {
        void getAuxCatalogue()
          .then((catalogue) => result(state, frame.id, catalogue))
          .catch((error: unknown) => failAux(state, frame.id, error));
        return;
      }
      case "models.auxConfig": {
        void Promise.resolve()
          .then(() => readAuxConfig())
          .then((config) => result(state, frame.id, config))
          .catch((error: unknown) => failAux(state, frame.id, error));
        return;
      }
      case "models.setAuxConfig": {
        let image: { provider: string; modelId: string } | null | undefined;
        let decision: { provider: string; modelId: string } | null | undefined;
        try {
          image = readAuxSelection(params, "image");
          decision = readAuxSelection(params, "decision");
        } catch (error) {
          failAux(state, frame.id, error);
          return;
        }
        if (image === undefined && decision === undefined) {
          fail(state, frame.id, "E_INVALID_PARAMS", "image or decision is required");
          return;
        }
        void setAuxConfig({ image, decision })
          .then((config) => {
            // Running sessions pick the new tools up on their next prompt.
            requestSessionResourceReload();
            result(state, frame.id, config);
          })
          .catch((error: unknown) => failAux(state, frame.id, error));
        return;
      }
      case "image.generate": {
        const prompt = readString(params, "prompt");
        if (!prompt) {
          fail(state, frame.id, "E_INVALID_PARAMS", "prompt is required");
          return;
        }
        let model: { provider: string; modelId: string } | null | undefined;
        try {
          model = readAuxSelection(params, "model");
        } catch (error) {
          failAux(state, frame.id, error);
          return;
        }
        void generateImage(prompt, model)
          .then((report) => result(state, frame.id, report))
          .catch((error: unknown) => failAux(state, frame.id, error));
        return;
      }
      case "toolOutput.read": {
        const file = readString(params, "file");
        if (!file) {
          fail(state, frame.id, "E_INVALID_PARAMS", "file is required");
          return;
        }
        if (!isToolOutputPath(file)) {
          fail(state, frame.id, "ACCESS_DENIED", "Not a persisted tool output path");
          return;
        }
        const offset = params.offset;
        const limit = params.limit;
        if (offset !== undefined && (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "offset must be a non-negative number");
          return;
        }
        if (
          limit !== undefined &&
          (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1 || limit > HISTORY_MAX_LIMIT)
        ) {
          fail(state, frame.id, "E_INVALID_PARAMS", `limit must be between 1 and ${HISTORY_MAX_LIMIT}`);
          return;
        }
        void readToolOutputPage(
          file,
          offset === undefined ? 0 : Math.floor(offset),
          limit === undefined ? HISTORY_DEFAULT_LIMIT : Math.floor(limit),
        )
          .then((page) => result(state, frame.id, page))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "superagent.overview": {
        // 只读：把域状态折成卡片模型。没启用就回 { enabled: false }，UI 直接不渲染。
        // 第一次访问时补一次启动：Host 常常先起来、后才有会话，那会儿派活还没条件。
        setPreferredSession(readString(params, "sessionId") ?? undefined);
        if (!superagentOverview()) void ensureSuperagentStarted(log).catch(() => {});
        const overview = superagentOverview();
        result(state, frame.id, overview ? superagentCard(overview, params) : superagentCardFor(params));
        return;
      }
      case "superagent.pause": {
        // 唯一的写操作：只翻一个开关，不中断在跑的 turn、不重建定时器。
        setPreferredSession(readString(params, "sessionId") ?? undefined);
        result(state, frame.id, superagentSetPaused(params.paused === true));
        return;
      }
      case "watchdog.status": {
        // 只读快照：纯程序层观测结果，不进 prompt、不触发任何模型调用。
        // `locale` 只决定 Host 造的那几句人话用什么语言，不影响任何判定。
        setWatchdogLocale(params.locale);
        result(state, frame.id, getWatchdogSnapshot());
        return;
      }
      case "watchdog.configure": {
        // 运行期调阈值：只写内存配置，不触发任何模型调用，也不重建定时器。
        const stallMs = params.stallMs;
        if (typeof stallMs !== "number" || !Number.isFinite(stallMs) || stallMs <= 0) {
          fail(state, frame.id, "E_INVALID_PARAMS", "stallMs must be a positive number");
          return;
        }
        result(state, frame.id, setWatchdogStallMs(stallMs));
        return;
      }
      case "watchdog.task": {
        const taskId = readString(params, "taskId");
        if (!taskId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "taskId is required");
          return;
        }
        result(state, frame.id, { task: getTaskStatus(taskId) });
        return;
      }
      case "subagents.list": {
        result(state, frame.id, { agents: listSubagents(), pools: listSubagentPools() });
        return;
      }
      // ---- 外壳层 HTTP 路由（P1-4：拆掉 Next server 后唯一的数据通道）----
      case "api.request": {
        void handleApiRequest(state, frame.id, params);
        return;
      }
      case "api.stream.close": {
        const streamId = readString(params, "streamId");
        if (!streamId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "streamId is required");
          return;
        }
        apiStreams.get(streamId)?.close();
        apiStreams.delete(streamId);
        result(state, frame.id, { ok: true });
        return;
      }
      case "subagents.stop": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        /**
         * 停之前先记下它属于哪个会话、叫什么名字：停完这条记录就变了。
         * 停掉之后还要做两件事（否则「刚打断又派活」）：
         *   1. 把它还没开跑的排队的活撤掉 —— 子 Agent 一收尾，pump 立刻取下一份；
         *   2. 豁免一次自动唤醒 —— 这一轮收尾回的那条交付不该把主 Agent 叫醒再派。
         */
        const target = listSubagents().find((agent) => agent.id === id);
        const ok = stopSubagent(id);
        if (ok && target) {
          dropSeatJobs(target.parentSessionId, target.name);
          suppressAutoResumeOnce(target.parentSessionId);
        }
        result(state, frame.id, { ok });
        return;
      }
      /**
       * 回收一条已收尾子 Agent 的明细。面板关掉抽屉、或人在显式要求回收时调。
       * 运行中的会被拒绝（ok:false）—— 回收不能变成"杀掉正在干活的"。
       */
      case "subagents.reclaim": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        result(state, frame.id, { ok: reclaimSubagent(id) });
        return;
      }
      /** 驻留观察：只有标了 resident 的记录不受自动淘汰。 */
      case "subagents.resident": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        const resident = params.resident !== false;
        result(state, frame.id, { ok: setSubagentResident(id, resident) });
        return;
      }
      /**
       * 面板「招募」：由人派一个子 Agent。
       *
       * 刻意不 await —— 一个子 Agent 可能跑几分钟，面板靠 `subagents` 的 SSE 看进度；
       * 阻塞在这里只会让 UI 转圈。启动失败（名字空、工具授权不足）走 fail 让面板能显示原因。
       */
      case "subagents.spawn": {
        const sessionId = readString(params, "sessionId");
        const cwd = readString(params, "cwd");
        const name = readString(params, "name");
        const task = readString(params, "task");
        if (!sessionId || !cwd || !name || !task) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId, cwd, name and task are required");
          return;
        }
        void spawnSubagent({ name, task, cwd, parentSessionId: sessionId }).catch((error) => {
          console.error("[subagents.spawn]", errorText(error));
        });
        result(state, frame.id, { started: true });
        return;
      }
      case "herdr.list": {
        result(state, frame.id, { agents: listHerdrAgents() });
        return;
      }
      /**
       * 协作黑板（多 agent 共用）。面板按 activeSessionId 拉最近一页；子会话 / 舰队 /
       * worker 的写入都折到父会话那块黑板上，所以这里只认会话 id，不认 agent id。
       */
      case "board.read": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const board = getCollabBoard(getAgentDir(), resolveBoardScope(sessionId).board);
        const since = typeof params.since === "number" ? params.since : undefined;
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        result(state, frame.id, board.read({ ...(since !== undefined ? { since } : {}), ...(limit !== undefined ? { limit } : {}) }));
        return;
      }
      /**
       * 人从面板写黑板（分配任务 / 答复 / 认领）。
       *
       * 作者身份由 Host 写死成 role=user：模型不能冒充人，人也别冒充模型。
       * kind / text / refs 的校验全部交给 CollabBoard（它是唯一真源）。
       */
      case "board.post": {
        const sessionId = readString(params, "sessionId");
        const text = readString(params, "text");
        if (!sessionId || !text) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId and text are required");
          return;
        }
        /**
         * 半声明在这里就拒掉：只给 deliveryMode 或只给 mergeAuthority，
         * 比两个都不给更危险 —— 人以为自己定过合并权限了，实际这单要么被下游拒，
         * 要么按默认 canonical + human 悄悄跑掉，两种都不是他点下去时以为的那件事。
         * 两个都不给是合法的「没声明」：下游会按默认走并在任务文本里标「未显式声明」。
         */
        const deliveryMode = readString(params, "deliveryMode");
        const mergeAuthority = readString(params, "mergeAuthority");
        if (Boolean(deliveryMode) !== Boolean(mergeAuthority)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "deliveryMode 与 mergeAuthority 必须成对给");
          return;
        }
        /**
         * 值域也要在这里拦。
         *
         * 拼错的 `"direct_pr"` 能通过上面的"成对"校验，然后在 board-dispatch 里被判成
         * 不合法 —— 那一步只会落一条中性 note，界面上仍然是「发送成功，只是棋子没动」。
         * 能在入口一次说清的事，不要留到下游靠人读板子发现。
         */
        if (deliveryMode && !(TASK_DELIVERY_MODES as readonly string[]).includes(deliveryMode)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "deliveryMode 必须是 " + TASK_DELIVERY_MODES.join(" / "));
          return;
        }
        if (mergeAuthority && !(MERGE_AUTHORITIES as readonly string[]).includes(mergeAuthority)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "mergeAuthority 必须是 " + MERGE_AUTHORITIES.join(" / "));
          return;
        }
        try {
          const board = getCollabBoard(getAgentDir(), resolveBoardScope(sessionId).board);
          /**
           * 交付策略的两个参数：缺省不传 = 没显式声明（Host 会按 canonical + human 走，
           * 并在任务文本里标「未显式声明」）。成对给了就原样透传，这里不做补全、
           * 也不猜值 —— 补全会把「人只填了一半」伪装成「人定过了」。
           */
          const entry = board.post({
            author: {
              id: "user:local",
              name: readString(params, "name") || "You",
              role: "user",
            },
            kind: (typeof params.kind === "string" ? params.kind : "note") as never,
            text,
            ...(Array.isArray(params.refs) ? { refs: params.refs.map((ref) => String(ref)) } : {}),
            /* 人贴的图/文件只带路径：漏了这一行，附件就在 Host 入口被静默丢掉，
               模型收到的永远是纯文本（面板上也不会有缩略图）。 */
            ...(Array.isArray(params.attachments) ? { attachments: params.attachments } : {}),
            /* 派活明细同理：漏了它，面板发出去的派活只有散文，下游判范围的
               change-scope 认不出「碰哪些文件」，一条也派不出去（reason=no-files）。
               形状与长度在 board.post 内部过 checkAssignContract，这里不另设一套规则。 */
            ...(Array.isArray(params.assign) ? { assign: params.assign } : {}),
          });
          /**
           * 人从面板写的派活也走同一条兜底：面板关着、或前端还没收到 subagents 推送时，
           * 这条记录同样要真的拉起子 Agent，否则右栏只有一张"正在派活"的卡。
           */
          void dispatchSeatAgents({
            sessionId,
            entry,
            cwd: sessionCwdOf(sessionId) ?? null,
            ...(deliveryMode ? { deliveryMode } : {}),
            ...(mergeAuthority ? { mergeAuthority } : {}),
          }).catch((error: unknown) => {
            /*
             * 这里曾经是 .catch(() => undefined)：派发一挂，界面照样显示「发送成功」，
             * 然后永远没动静 —— 黑板假装派了、子 agent 一个没起，排查时没有任何线索。
             * 至少留一行日志，别让失败只存在于「什么都没发生」里。
             */
            console.warn(
              "[board.post] dispatchSeatAgents failed",
              sessionId,
              error instanceof Error ? error.message : String(error),
            );
          });
          result(state, frame.id, { entry, head: board.head });
        } catch (error) {
          fail(state, frame.id, "E_INVALID_PARAMS", errorText(error));
        }
        return;
      }
      /**
       * 人审门批复（协作面板的按钮走这条）。
       *
       * UI 不直接改 `.pi`：Host 是计划的唯一写者，面板只发一个"决定"。
       * cwd 由面板给（它知道当前会话在哪个仓库），但改文件前必须先确认这里真有 loop 计划。
       */
      case "loop.decide": {
        const cwd = readString(params, "cwd");
        const taskId = readString(params, "taskId");
        const decision = readString(params, "decision");
        if (!cwd || !taskId || (decision !== "approve" && decision !== "reject")) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd, taskId, decision(approve|reject) are required");
          return;
        }
        const feedback = readString(params, "feedback");
        const decided = decideLoopTask(cwd, {
          taskId,
          decision,
          ...(feedback ? { feedback } : {}),
        });
        if (!decided.ok) {
          // 具体原因放在消息里：RPC 错误码是闭合集合，不值得为一句话扩协议。
          fail(state, frame.id, "E_INVALID_PARAMS", decided.code + "：" + decided.reason);
          return;
        }
        // 批复要留痕：面板上点一下如果不进流水，别人只看到"提问消失了"。
        const sessionId = readString(params, "sessionId");
        if (sessionId) {
          try {
            const board = getCollabBoard(getAgentDir(), resolveBoardScope(sessionId).board);
            board.post({
              author: { id: "user:local", name: "You", role: "user" },
              kind: "note",
              text: decided.text.split("\n")[0] ?? decided.text,
            });
          } catch {
            // 黑板只是观测面。
          }
        }
        result(state, frame.id, { ok: true, text: decided.text, taskId, decision, wasPending: decided.wasPending });
        return;
      }
      /** 关掉账本里开着的那一轮：手动「停止 Loop」时和会话 abort 一起调。 */
      case "loop.abort": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        abortIteration(cwd);
        result(state, frame.id, { ok: true });
        return;
      }
      /**
       * loop 只读快照（面板的迭代条与轮次面板）。
       * 只读所以不校验 origin；写口才需要，见 loop.decide。
       */
      case "loop.status": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        result(state, frame.id, readLoopStatus(cwd));
        return;
      }
      /**
       * 常驻舰队配置。配置存在 `<agentDir>/fleet/agents.json`，
       * 重启后 `fleet.list` 原样回显；唤醒才会真正建会话（且不烧首轮 token）。
       */
      case "fleet.list": {
        result(state, frame.id, {
          profiles: listFleetProfiles(getAgentDir()),
          agents: listHerdrAgents(),
        });
        return;
      }
      case "fleet.save": {
        try {
          const profile = saveFleetProfile(getAgentDir(), params.profile);
          result(state, frame.id, { profile });
        } catch (error) {
          fail(state, frame.id, "E_INVALID_PARAMS", errorText(error));
        }
        return;
      }
      case "fleet.delete": {
        result(state, frame.id, { ok: deleteFleetProfile(getAgentDir(), readString(params, "id") ?? "") });
        return;
      }
      case "fleet.import": {
        try {
          const profiles = importFleetProfiles(getAgentDir(), params.payload);
          result(state, frame.id, { profiles });
        } catch (error) {
          fail(state, frame.id, "E_INVALID_PARAMS", errorText(error));
        }
        return;
      }
      case "fleet.wake": {
        const id = readString(params, "id");
        const profile = id ? getFleetProfile(getAgentDir(), id) : null;
        if (!profile) {
          fail(state, frame.id, "E_INVALID_PARAMS", `No fleet profile with id "${id ?? ""}"`);
          return;
        }
        try {
          const agent = wakeFleetAgent({
            name: profile.name,
            cwd: readString(params, "cwd") ?? process.cwd(),
            parentSessionId: readString(params, "parentSessionId") ?? "desktop",
            systemPrompt: profile.systemPrompt,
            tools: profile.tools,
          });
          result(state, frame.id, { agent });
        } catch (error) {
          fail(state, frame.id, "INTERNAL", errorText(error));
        }
        return;
      }
      case "fleet.message": {
        const id = readString(params, "id");
        const message = readString(params, "message");
        if (!id || !message) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id and message are required");
          return;
        }
        void sendHerdrMessage(id, message)
          .then((outcome) =>
            result(state, frame.id, {
              ok: outcome.ok,
              agent: outcome.agent,
              text: outcome.text,
            }),
          )
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      /**
       * 面板手动派生：与模型调 `herdr_spawn` 走同一个 spawnHerdrAgent，
       * 区别只是 parentSessionId 由渲染层给（没有父会话就落回 "desktop"）。
       * cwd 必须先过正常文件策略，避免面板变成任意路径启动器。
       */
      case "herdr.spawn": {
        const name = readString(params, "name");
        const task = readString(params, "task");
        const cwd = readString(params, "cwd");
        if (!name || !task || !cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "name, task and cwd are required");
          return;
        }
        const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
        void authorizePath(cwd, "write")
          .then((authorized: string) => {
            const agent = spawnHerdrAgent({
              name,
              task,
              cwd: authorized,
              parentSessionId: readString(params, "parentSessionId") ?? "desktop",
              ...(timeoutMs ? { timeoutMs } : {}),
            });
            result(state, frame.id, { agent });
          })
          .catch((error: unknown) => {
            if (error instanceof AccessDeniedError) {
              fail(state, frame.id, "ACCESS_DENIED", error.message);
              return;
            }
            fail(state, frame.id, "INTERNAL", errorText(error));
          });
        return;
      }
      case "herdr.stop": {
        const id = readString(params, "id");
        if (!id) {
          fail(state, frame.id, "E_INVALID_PARAMS", "id is required");
          return;
        }
        /* 同 subagents.stop：停完清掉这一席位还没开跑的活，并豁免一次自动唤醒。 */
        const target = getHerdrAgent(id);
        void stopHerdrAgent(id)
          .then((ok) => {
            if (ok && target) {
              dropSeatJobs(target.parentSessionId, target.name);
              suppressAutoResumeOnce(target.parentSessionId);
            }
            result(state, frame.id, { ok });
          })
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      /**
       * 活会话清单（`/api/agents` 的快照来源）。
       *
       * 必须在这里也开一份：同名的 case 之前只挂在 WebSocket 那道 `onCall`
       * 表面（插件侧），而 `/api/agents` 走的是**命名管道**这条 RPC —— 于是每次
       * 前端对账都吃到 `E_UNKNOWN_METHOD / Unknown method: session.list`，
       * 底部状态条永远"没人在跑"。两处读同一份真相（listRpcSessions）。
       */
      case "session.list": {
        result(state, frame.id, { sessions: listRpcSessions().map((session) => session.sessionId) });
        return;
      }
      /**
       * 工作区健康：会话锁 / 只读态 / 心跳 / 守卫开关 / worker 状态行。
       *
       * 判据必须在这里算：锁的持有者通常就是**本进程**（开会话时抢的锁），
       * 让渲染进程拿自己的 pid 去比会天天误报「只读」。process.pid 只有在 Host 里才对。
       */
      case "session.health": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        void authorizePath(cwd, "read")
          .then((authorized: string) => {
            /* sessionId 缺失时保持旧的「同 pid 放行」：老前端不会带这个参数。 */
            const sessionId = readString(params, "sessionId") ?? undefined;
            const health: SessionHealth = collectSessionHealth({
              cwd: authorized,
              pid: process.pid,
              ...(sessionId ? { sessionId } : {}),
            });
            result(state, frame.id, health);
          })
          .catch((error: unknown) => {
            if (error instanceof AccessDeniedError) {
              fail(state, frame.id, "ACCESS_DENIED", error.message);
              return;
            }
            fail(state, frame.id, "INTERNAL", errorText(error));
          });
        return;
      }
      /**
       * 收尾守卫总开关。守卫读的是**本进程**的 PIFORGE_TURNEND_GUARD，
       * 所以开关必须落在本进程；渲染层改自己的 env 只会显示成功而什么都不改。
       */
      case "guard.flag": {
        if (typeof params.enabled !== "boolean") {
          fail(state, frame.id, "E_INVALID_PARAMS", "enabled must be a boolean");
          return;
        }
        if (params.enabled) {
          delete process.env.PIFORGE_TURNEND_GUARD;
        } else {
          process.env.PIFORGE_TURNEND_GUARD = "0";
        }
        result(state, frame.id, { enabled: process.env.PIFORGE_TURNEND_GUARD !== "0" });
        return;
      }
      case "env.probe": {
        if (params.refresh !== undefined && typeof params.refresh !== "boolean") {
          fail(state, frame.id, "E_INVALID_PARAMS", "refresh must be a boolean");
          return;
        }
        void probeDevEnvironment({ refresh: params.refresh === true })
          .then((report) => result(state, frame.id, report))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "decision.classify": {
        const state0 = params.state;
        if (!state0 || typeof state0 !== "object" || Array.isArray(state0)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "state must be an object");
          return;
        }
        const questions = params.questions;
        if (!Array.isArray(questions) || questions.length === 0) {
          fail(state, frame.id, "E_INVALID_PARAMS", "questions must be a non-empty array");
          return;
        }
        let model: { provider: string; modelId: string } | null | undefined;
        try {
          model = readAuxSelection(params, "model");
        } catch (error) {
          failAux(state, frame.id, error);
          return;
        }
        void classifyDecision({
          state: state0 as Record<string, unknown>,
          questions: questions as DecisionQuestion[],
          model,
        })
          .then((report) => result(state, frame.id, report))
          .catch((error: unknown) => failAux(state, frame.id, error));
        return;
      }

      // ---------------------------------------------------------------------
      // Host-owned Git worktree clone
      // ---------------------------------------------------------------------
      case "workspace.cloneSession": {
        const sessionId = readString(params, "sessionId");
        const sessionFile = readString(params, "sessionFile");
        const sourceCwd = readString(params, "sourceCwd");
        const targetCwd = readString(params, "targetCwd");
        if (!sessionId || !sessionFile || !sourceCwd || !targetCwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId, sessionFile, sourceCwd and targetCwd are required");
          return;
        }
        const branchName = readOptionalString(params, "branchName");
        const name = readOptionalString(params, "name");
        void cloneSessionToWorktree({
          sessionId,
          sessionFile,
          sourceCwd,
          targetCwd,
          ...(branchName ? { branchName } : {}),
          ...(name ? { name } : {}),
        })
          .then((cloned) => result(state, frame.id, cloned))
          .catch((error: unknown) => {
            if (error instanceof GitWorktreeError) {
              fail(state, frame.id, error.code, error.message);
              return;
            }
            if (error instanceof AccessDeniedError) {
              fail(state, frame.id, "ACCESS_DENIED", error.message);
              return;
            }
            fail(state, frame.id, "INTERNAL", errorText(error));
          });
        return;
      }

      // ---------------------------------------------------------------------
      // Session branches
      // ---------------------------------------------------------------------
      case "sessions.getBranches": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const filePath = readOptionalString(params, "filePath");
        void getSessionBranches({ sessionId, ...(filePath ? { filePath } : {}) })
          .then((branches) => result(state, frame.id, branches))
          .catch((error: unknown) => failBranch(state, frame.id, error));
        return;
      }
      case "sessions.switchBranch": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const leafId = params.leafId;
        if (leafId !== null && typeof leafId !== "string") {
          fail(state, frame.id, "E_INVALID_PARAMS", "leafId must be a string or null");
          return;
        }
        const filePath = readOptionalString(params, "filePath");
        void switchSessionBranch({
          sessionId,
          leafId,
          ...(filePath ? { filePath } : {}),
          ...(params.summarize === true ? { summarize: true } : {}),
        })
          .then((switched) => result(state, frame.id, switched))
          .catch((error: unknown) => failBranch(state, frame.id, error));
        return;
      }

      // ---------------------------------------------------------------------
      // Session metadata / mutation
      // ---------------------------------------------------------------------
      case "sessions.locate": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const session = getRpcSession(sessionId);
        if (!session?.isAlive()) {
          result(state, frame.id, { filePath: null, live: false });
          return;
        }
        result(state, frame.id, { filePath: session.inner.sessionFile ?? "", live: true });
        return;
      }
      case "sessions.state": {
        const sessionId = readString(params, "sessionId");
        if (!sessionId) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId is required");
          return;
        }
        const session = getRpcSession(sessionId);
        if (!session?.isAlive()) {
          result(state, frame.id, { running: false });
          return;
        }
        let liveHeader: { id: string; cwd: string; timestamp: string } | undefined;
        try {
          const header = session.inner.sessionManager.getHeader();
          if (header) {
            liveHeader = {
              id: sessionId,
              cwd: header.cwd ?? "",
              timestamp: header.timestamp ?? new Date().toISOString(),
            };
          }
        } catch {
          // Header is best effort.
        }
        result(state, frame.id, {
          running: true,
          state: session.peekState(),
          ...(liveHeader ? { liveHeader } : {}),
        });
        return;
      }
      case "sessions.rename": {
        const sessionId = readString(params, "sessionId");
        const filePath = readString(params, "filePath");
        if (!sessionId || !filePath || typeof params.name !== "string") {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId, filePath and name are required");
          return;
        }
        void renameSession(sessionId, filePath, params.name)
          .then(() => result(state, frame.id, { ok: true }))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "sessions.delete": {
        const sessionId = readString(params, "sessionId");
        const filePath = readString(params, "filePath");
        if (!sessionId || !filePath) {
          fail(state, frame.id, "E_INVALID_PARAMS", "sessionId and filePath are required");
          return;
        }
        void deleteSession(sessionId, filePath)
          .then(() => {
            forgetPendingSessionLeaf(sessionId);
            result(state, frame.id, { ok: true });
          })
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }

      // ---------------------------------------------------------------------
      // File access policy (Next performs the IO on the returned path)
      // ---------------------------------------------------------------------
      case "files.addRoot": {
        // 新建/新加入侧栏的项目：立刻登记为允许根并清缓存，不等第一场会话落盘。
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        addAllowedRoot(cwd);
        result(state, frame.id, { cwd });
        return;
      }
      case "files.allowedRoots": {
        void getAllowedRoots()
          .then((roots) => result(state, frame.id, { roots: [...roots] }))
          .catch((error: unknown) => fail(state, frame.id, "INTERNAL", errorText(error)));
        return;
      }
      case "files.applyCode": {
        const filePath = readString(params, "path");
        const content = typeof params.content === "string" ? params.content : null;
        const mode = params.mode;
        if (!filePath || content === null || (mode !== "overwrite" && mode !== "append")) {
          fail(state, frame.id, "E_INVALID_PARAMS", "path, content and mode ('overwrite'|'append') are required");
          return;
        }
        void applyCodeToFile({ path: filePath, content, mode })
          .then((applied) => result(state, frame.id, applied))
          .catch((error: unknown) => {
            if (error instanceof AccessDeniedError) {
              fail(state, frame.id, "ACCESS_DENIED", error.message);
              return;
            }
            if (error instanceof FileApplyError) {
              fail(state, frame.id, error.code, error.message);
              return;
            }
            fail(state, frame.id, "INTERNAL", errorText(error));
          });
        return;
      }
      case "files.setScope": {
        // Next 在活动会话切换时上报「当前项目」；隔离开启时它就是唯一允许的根。
        const cwd = params.cwd;
        if (cwd !== null && cwd !== undefined && typeof cwd !== "string") {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd must be a string or null");
          return;
        }
        setActiveScope(typeof cwd === "string" ? cwd : null);
        result(state, frame.id, { cwd: getActiveScope() });
        return;
      }
      case "files.authorize": {
        const target = readString(params, "path");
        const op = params.op;
        if (!target || (op !== "read" && op !== "write" && op !== "list")) {
          fail(state, frame.id, "E_INVALID_PARAMS", "path and op (read|write|list) are required");
          return;
        }
        const scope = typeof params.scope === "string" ? params.scope : null;
        void authorizePath(target, op, scope)
          .then((realPath) => result(state, frame.id, { realPath }))
          .catch((error: unknown) => {
            if (error instanceof AccessDeniedError) {
              fail(state, frame.id, "ACCESS_DENIED", error.message);
              return;
            }
            fail(state, frame.id, "INTERNAL", errorText(error));
          });
        return;
      }

      // ---------------------------------------------------------------------
      // Browser bridge
      // ---------------------------------------------------------------------
      case "browser.poll": {
        recordBrowserPoll();
        result(state, frame.id, { connected: true, commands: takeBrowserCommands() });
        return;
      }
      case "browser.pushSnapshot": {
        if (!isRecord(params.snapshot)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "snapshot is required");
          return;
        }
        pushBrowserSnapshot(params.snapshot as Partial<BrowserPageSnapshot>);
        result(state, frame.id, { ok: true });
        return;
      }
      case "browser.resolveCommand": {
        if (!isRecord(params.result) || typeof params.result.id !== "string") {
          fail(state, frame.id, "E_INVALID_PARAMS", "result.id is required");
          return;
        }
        resolveBrowserCommand(params.result as unknown as BrowserCommandResult);
        result(state, frame.id, { ok: true });
        return;
      }

      // ---------------------------------------------------------------------
      // Trust
      // ---------------------------------------------------------------------
      case "trust.evaluate": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        result(
          state,
          frame.id,
          evaluateProjectTrust(cwd, {
            sessionOnlyTrust: getSessionOnlyTrustMap(),
            forceTrusted: params.forceTrusted === true,
          }),
        );
        return;
      }
      case "trust.apply": {
        const cwd = readString(params, "cwd");
        if (!cwd || !isTrustOptionId(params.optionId)) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd and a valid optionId are required");
          return;
        }
        const applied = applyTrustDecision(cwd, params.optionId, {
          sessionOnlyTrust: getSessionOnlyTrustMap(),
        });
        result(state, frame.id, { success: true, ...applied });
        return;
      }

      // ---------------------------------------------------------------------
      // Long-term memory
      // ---------------------------------------------------------------------
      case "memory.health": {
        void (async () => {
          const service = getMemoryService();
          const health = await service.health();
          result(state, frame.id, { ...health, enabled: service.isEnabled() });
        })().catch((error: unknown) => failLtm(state, frame.id, error));
        return;
      }
      case "memory.recall": {
        const cwd = readString(params, "cwd");
        const query = readString(params, "q");
        if (!cwd || !query) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd and q are required");
          return;
        }
        const service = getMemoryService();
        if (!service.isEnabled()) {
          fail(state, frame.id, "LTM_DISABLED", "Long-term memory is disabled");
          return;
        }
        const limit = parseLimit(params.limit);
        void service.recallFromCwd(cwd, { query, limit })
          .then((hits) => result(state, frame.id, { hits }))
          .catch((error: unknown) => failLtm(state, frame.id, error));
        return;
      }
      case "memory.remember": {
        const parsed = parseRememberBody(params);
        if (!parsed.ok) {
          fail(state, frame.id, "E_INVALID_PARAMS", parsed.error);
          return;
        }
        const service = getMemoryService();
        if (!service.isEnabled()) {
          fail(state, frame.id, "LTM_DISABLED", "Long-term memory is disabled");
          return;
        }
        const { cwd, ...input } = parsed.value;
        void service.rememberFromCwd(cwd, input)
          .then((remembered) => result(state, frame.id, remembered))
          .catch((error: unknown) => failLtm(state, frame.id, error));
        return;
      }
      case "memory.forget": {
        const parsed = parseForgetBody(params);
        if (!parsed.ok) {
          fail(state, frame.id, "E_INVALID_PARAMS", parsed.error);
          return;
        }
        const service = getMemoryService();
        if (!service.isEnabled()) {
          fail(state, frame.id, "LTM_DISABLED", "Long-term memory is disabled");
          return;
        }
        const { cwd, ...input } = parsed.value;
        void service.forgetFromCwd(cwd, input)
          .then((forgotten) => result(state, frame.id, forgotten))
          .catch((error: unknown) => failLtm(state, frame.id, error));
        return;
      }
      case "memory.stats": {
        const cwd = readString(params, "cwd");
        if (!cwd) {
          fail(state, frame.id, "E_INVALID_PARAMS", "cwd is required");
          return;
        }
        const service = getMemoryService();
        if (!service.isEnabled()) {
          fail(state, frame.id, "LTM_DISABLED", "Long-term memory is disabled");
          return;
        }
        void service.statsFromCwd(cwd)
          .then((stats) => result(state, frame.id, stats))
          .catch((error: unknown) => failLtm(state, frame.id, error, true));
        return;
      }

      case "models.refresh": {
        // Credentials or models.json changed: drop cached auxiliary runtime
        // state so image/decision calls resolve fresh auth.
        invalidateAuxRuntime();
        requestSessionResourceReload();
        result(state, frame.id, { sessions: listRpcSessions().length });
        return;
      }
      default:
        fail(state, frame.id, "E_UNKNOWN_METHOD", `Unknown method: ${frame.method}`);
    }
  }

  function handleFrame(state: ConnectionState, frame: ClientFrame): void {
    if (!state.handshaken) {
      if (frame.kind !== "hello") {
        fail(state, null, "E_PROTOCOL", "Handshake required", true);
        return;
      }
      handleHello(state, frame);
      return;
    }

    switch (frame.kind) {
      case "pong":
        state.lastPongAt = Date.now();
        return;
      case "cancel":
        // Long-running methods are resolved by their own handlers (stop /
        // restart); per-request cancellation lands with the Pi SDK migration.
        return;
      case "req":
        handleRequest(state, frame);
        return;
      case "hello":
        fail(state, null, "E_PROTOCOL", "Already handshaken", true);
        return;
    }
  }

  function handleConnection(socket: Socket): void {
    connections += 1;
    socket.setNoDelay(true);
    const state: ConnectionState = {
      socket,
      buffer: Buffer.alloc(0),
      handshaken: false,
      closed: false,
      handshakeTimer: null,
      heartbeatTimer: null,
      lastPongAt: Date.now(),
      pingNonce: 0,
      features: [],
    };
    sockets.add(state);

    state.handshakeTimer = setTimeout(() => {
      if (!state.handshaken) closeConnection(state, "handshake timeout");
    }, HANDSHAKE_TIMEOUT_MS);
    state.handshakeTimer.unref?.();

    socket.on("data", (chunk: Buffer) => {
      if (state.closed) return;
      state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);

      // A huge frame without a newline must not be buffered forever.
      if (state.buffer.length > MAX_FRAME_BYTES && state.buffer.indexOf(0x0a) === -1) {
        log(`frame exceeds ${MAX_FRAME_BYTES} bytes; dropping connection`);
        socket.destroy();
        closeConnection(state, "frame too large");
        return;
      }

      let newlineIndex = state.buffer.indexOf(0x0a);
      while (newlineIndex !== -1) {
        const line = state.buffer.subarray(0, newlineIndex).toString("utf8");
        state.buffer = state.buffer.subarray(newlineIndex + 1);
        if (line.trim().length > 0) {
          const frame = parseClientFrame(line);
          if (!frame) {
            log("received malformed frame");
            socket.destroy();
            closeConnection(state, "malformed frame");
            return;
          }
          handleFrame(state, frame);
          if (state.closed) return;
        }
        newlineIndex = state.buffer.indexOf(0x0a);
      }
    });

    socket.on("error", (error) => {
      if (!state.closed) log(`socket error: ${error.message}`);
      closeConnection(state, "socket error");
    });
    socket.on("close", () => {
      closeConnection(state, "remote closed");
    });
  }

  function health(): HostHealth {
    return {
      ok: true,
      pid: process.pid,
      uptimeMs: Date.now() - startedAt,
      protocolVersion: PROTOCOL_VERSION,
      connections,
      handshaked,
      requests,
      processes: listManagedProcesses().length,
      sessions: listRpcSessions().length,
    };
  }

  async function close(): Promise<void> {
    if (closing) return closing;
    closing = (async () => {
      listenersDetached = true;
      removeDiscovery(process.pid);
      offHerdrChange();
      offSessionsChange();
      offSessionActivity();
      offProcessesChange();
      offTerminalChange();
      offSubagentsChange();
      // 看门狗只读常驻：关 Host 的时候顺手停掉扫描定时器（不写任何文件）。
      stopWatchdogTimer();
      clearBroadcastTimers();
      for (const state of [...sockets]) {
        try {
          state.socket.destroy();
        } catch {
          // Already gone.
        }
        closeConnection(state, "host shutdown");
      }
      subscriptions.clear();

      try {
        await stopAllOrchestratorTasks();
      } catch (error) {
        log(`failed to stop orchestrator workers: ${errorText(error)}`);
      }
      offOrchestratorChange();
      try {
        stopPlugins();
      } catch (error) {
        log(`failed to stop plugins: ${errorText(error)}`);
      }
      try {
        await wsServer.close();
      } catch (error) {
        log(`failed to close websocket bus: ${errorText(error)}`);
      }
      try {
        await fabricService?.stop();
      } catch (error) {
        log(`failed to stop fabric: ${errorText(error)}`);
      }
      fabricService = null;

      for (const subscriptionId of [...agentSubscriptions.keys()]) {
        removeAgentSubscription(subscriptionId);
      }

      // Drain agent sessions first so their final .jsonl writes are flushed,
      // then kill the managed process trees.
      try {
        const closed = await destroyAllRpcSessions();
        if (closed > 0) log(`closed ${closed} agent session(s)`);
      } catch (error) {
        log(`failed to close agent sessions: ${errorText(error)}`);
      }

      // Cascade cleanup: every shell wrapper/dev server spawned by this host
      // is killed as a process tree before the host exits.
      try {
        await closeAllMcpClients();
      } catch (error) {
        log(`failed to close MCP management connections: ${errorText(error)}`);
      }
      clearAllBrowserSessionGrants();
      clearPendingSessionLeaves();

      try {
        await stopAllSubagents();
      } catch (error) {
        log(`failed to stop sub-agents: ${errorText(error)}`);
      }
      try {
        await stopAllHerdrAgents();
      } catch (error) {
        log(`failed to stop fleet agents: ${errorText(error)}`);
      }

      try {
        const stopped = await stopAllManagedProcesses();
        if (stopped > 0) log(`stopped ${stopped} managed process(es)`);
      } catch (error) {
        log(`failed to stop managed processes: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Clean shutdown: remove this host's process-state file so the next
      // start has nothing to reap.
      shutdownProcessInstanceState({ keepForReaper: hasFailedProcessCleanup() });

      await new Promise<void>((resolve) => {
        if (!server) {
          cleanupEndpoint();
          resolve();
          return;
        }
        server.close(() => {
          cleanupEndpoint();
          resolve();
        });
      });
    })();
    return closing;
  }

  function cleanupEndpoint(): void {
    if (process.platform === "win32") return;
    try {
      if (existsSync(options.endpoint)) unlinkSync(options.endpoint);
    } catch {
      // A stale socket file is harmless; the next start removes it.
    }
  }

  async function start(): Promise<void> {
    try {
      syncCustomProvidersToModels();
    } catch (error) {
      log(`custom provider sync failed: ${errorText(error)}`);
    }
    // 一次性补写推荐 pi 设置（只在键缺失时写，绝不覆盖用户手改值）。
    try {
      const applied = ensureRecommendedPiSettings(getAgentDir());
      if (applied.written.length > 0) {
        log(`pi settings defaults applied: ${applied.written.join(", ")}`);
      }
    } catch (error) {
      log(`pi settings defaults failed: ${errorText(error)}`);
    }
    // Rust 侧件的 MCP 条目：同样只补一次（用户删掉就不再塞回去）。
    try {
      const mcp = ensureRecommendedMcpServer(getAgentDir(), { projectRoot: process.cwd() });
      if (mcp.written) log(`mcp defaults applied: piforge-core → ${mcp.binaryPath}`);
      else if (mcp.skipped === "no-binary") log("mcp defaults skipped: piforge-core binary not found");
    } catch (error) {
      log(`mcp defaults failed: ${errorText(error)}`);
    }
    prepareEndpoint(options.endpoint);
    hostPhase("config.sync");
    server = createServer(handleConnection);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server?.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server?.off("error", onError);
        resolve();
      };
      server!.once("error", onError);
      server!.once("listening", onListening);
      server!.listen(options.endpoint);
    });

    hostPhase("pipe.listen");
    server.on("error", (error) => {
      log(`server error: ${error.message}`);
      options.onFatal?.(error);
    });

    // Crash recovery: register this host instance, then reap process trees
    // left by a previous host that is no longer heartbeating. Runs async so a
    // slow identity check (PowerShell/ps) never delays readiness.
    ensureProcessInstanceState();
    void reapOrphanedProcesses({ ownInstanceId: getProcessInstanceId(), log })
      .then((report) => {
        if (report.reaped.length > 0) {
          log(`crash reaper: terminated ${report.reaped.length} orphaned process tree(s)`);
        }
        if (report.failed.length > 0) {
          log(`crash reaper: ${report.failed.length} record(s) left running (fail-closed)`);
        }
      })
      .catch((error: unknown) => log(`crash reaper failed: ${errorText(error)}`));

    try {
      await wsServer.start();
    } catch (error) {
      log(`websocket bus failed to start: ${errorText(error)}`);
      throw error;
    }
    hostPhase("ws.bus");

    // 跨机 Fabric：只在后台起，不阻断 Host 就绪（端口被占 / 无网卡都要能继续跑）。
    void startFabric().catch((error: unknown) => log(`fabric failed to start: ${errorText(error)}`));

    try {
      await initPlugins({
        wsUrl: wsServer.info().wsUrl,
        token: options.token,
        log,
      });
    } catch (error) {
      log(`plugin manager failed to initialize: ${errorText(error)}`);
    }
    hostPhase("plugins.init");

    // 桌面端不监听 HTTP：外部客户端（scripts/agui-tail.ts）靠这份文件找到管道与 token。
    writeDiscovery({
      endpoint: options.endpoint,
      token: options.token,
      pid: process.pid,
      startedAt: Date.now(),
    });

    options.onReady?.(options.endpoint);

    /**
     * 预热"进程内 API 客户端"（路由 → Host 的环回管道）。
     *
     * 实测：`files.authorize` 的**首**调用要 418 ms（建连 + 握手 + 读 allowed-roots），
     * 之后的调用只要 1 ms。而渲染进程第一批请求（files.list / git.status / sessions）
     * 几乎同时到达，撞上冷启动会一起排队 —— 实测这一段把 Host 的 CPU 顶到 64%，
     * 10 s 平均下来就是 8–10%。
     *
     * 放在 onReady **之后**、fire-and-forget：不拖慢 `host_ready`，但等渲染进程
     * 开始请求时连接已经热了。
     */
    void (async () => {
      try {
        const { getAgentHostClient } = await import("../lib/agent-host-client.ts");
        const client = getAgentHostClient();
        await client.call("host.health", {}, { timeoutMs: 5_000 });
        // 顺手把文件授权链路的 allowed-roots 也读一遍（同一次冷启动的成本）。
        await client.call("files.allowedRoots", {}).catch(() => {});
        /**
         * 文件树第一次点击走 `/api/files` → lib/host-files → allowed-roots，
         * 这条链过去在 import 时把整个 Pi SDK 拉进来（实测 1.3 s，端到端 2.4 s）。
         * 依赖已经切断，但 session cwds 仍要扫一遍磁盘（671 个 header）；
         * 在这里先算热，用户点击时只付一次缓存命中的钱。
         */
        const { getAllowedRoots } = await import("./allowed-roots.ts");
        await getAllowedRoots().catch(() => {});
        /**
         * 同一条链路的后半段：`lib/host-files.ts` 自己的首次 import 还有 ~84 ms
         *（实测），跟 allowed-roots 一起预热，第一次点击就只剩缓存命中。
         */
        await import("../lib/host-files.ts").catch(() => {});
        log("api client prewarmed");
      } catch (error) {
        log(`api client prewarm failed: ${errorText(error)}`);
      }
    })();
  }

  return {
    endpoint: options.endpoint,
    start,
    close,
    health,
  };
}

