/**
 * Method map for the Agent Host contract.
 *
 * Naming: `<domain>.<verb>`, lower-case, dot separated. Parameters and
 * results are always objects so additive fields stay backwards compatible.
 */
import type { SessionHealth } from "../lib/collab/session-health.ts";
import type {
  AgentCommandDto,
  AgentLiveState,
  AgentModeDto,
  SessionLiveHeader,
  ToolPresetDto,
} from "./domains/agent.ts";
import type {
  BrowserCommand,
  BrowserCommandResult,
  BrowserPageSnapshot,
} from "./domains/browser.ts";
import type { DevEnvironmentReport } from "./domains/dev-environment.ts";
import type { SessionBranches, SessionBranchSwitchResult } from "./domains/sessions.ts";
import type { SubagentPoolBudget, SubagentView } from "./domains/subagents.ts";
import type { FleetAgentProfile } from "./domains/fleet.ts";
import type { ToolOutputPageDto } from "./domains/tool-outputs.ts";
import type {
  AuxModelCatalogue,
  AuxModelConfig,
  AuxModelSelection,
  DecisionQuestion,
  DecisionReport,
  ImageGenerationReport,
} from "./domains/aux-models.ts";
import type {
  McpAuthState,
  McpConnectionConfig,
  McpConnectionReport,
  McpPendingLogin,
  McpResourceReadResult,
  McpScope,
  McpServerRef,
} from "./domains/mcp.ts";
import type {
  MemoryHealth,
  MemoryStats,
  MemoryType,
  RecallHit,
} from "./domains/memory.ts";
import type { ManagedProcessView } from "./domains/processes.ts";
import type { HerdrAgentView } from "./domains/herdr.ts";
import type {
  OrchestratorSpawnInput,
  OrchestratorTaskView,
} from "./domains/orchestrator.ts";
import type { PluginView } from "./domains/plugins.ts";
import type {
  CustomProviderInput,
  CustomProviderView,
  HostTransportInfo,
} from "./domains/providers.ts";
import type { TerminalBlock, TerminalBlockStatus } from "./domains/terminal.ts";
import type {
  InterventionActionType,
  InterventionResult,
  WatchdogConfigView,
  WatchdogSnapshot,
  WatchdogTaskView,
} from "./domains/watchdog.ts";
import type {
  NeedsTrustPayload,
  TrustOptionId,
} from "./domains/trust.ts";
import type { GlobalTopic } from "./events.ts";

export interface HostHealth {
  ok: boolean;
  pid: number;
  uptimeMs: number;
  protocolVersion: number;
  /** Connections accepted since host start. */
  connections: number;
  /** Connections that completed the handshake. */
  handshaked: number;
  /** Requests handled since host start. */
  requests: number;
  /** Managed background processes currently tracked (running or exited). */
  processes: number;
  /** Live agent sessions. */
  sessions: number;
}

export type TrustGateResult =
  | { action: "proceed"; trusted: boolean }
  | { action: "prompt"; payload: NeedsTrustPayload };

/** 舰队配置的输入草稿（保存 / 导入都接受不完整字段，服务端会校验）。 */
export interface FleetProfileInput {
  id?: string;
  name: string;
  systemPrompt: string;
  tools?: string[];
  persistent?: boolean;
}

export interface AgentHostMethods {
  "host.health": {
    params: Record<string, never>;
    result: HostHealth;
  };
  "host.shutdown": {
    params: { drainMs?: number };
    result: { closedSessions: number; stoppedProcesses: number };
  };
  "host.subscribe": {
    params: { topics: GlobalTopic[] };
    result: { subscriptionId: string };
  };
  "host.unsubscribe": {
    params: { subscriptionId: string };
    result: { ok: true };
  };
  "host.transport": {
    params: Record<string, never>;
    result: HostTransportInfo;
  };

  // ---- model-agnostic custom providers ----
  "models.providers.list": {
    params: Record<string, never>;
    result: { providers: CustomProviderView[] };
  };
  "models.providers.save": {
    params: CustomProviderInput;
    result: { provider: CustomProviderView };
  };
  "models.providers.remove": {
    params: { id: string };
    result: { ok: true };
  };

  // ---- sandboxed plugins ----
  "plugins.list": {
    params: Record<string, never>;
    result: { plugins: PluginView[]; transport: HostTransportInfo };
  };
  "plugins.setEnabled": {
    params: { id: string; enabled: boolean };
    result: { plugin: PluginView };
  };
  "plugins.reload": {
    params: Record<string, never>;
    result: { plugins: PluginView[] };
  };

  // ---- process-isolated orchestration workers ----
  "orchestrator.spawn": {
    params: OrchestratorSpawnInput;
    result: { task: OrchestratorTaskView };
  };
  "orchestrator.list": {
    params: Record<string, never>;
    result: { tasks: OrchestratorTaskView[] };
  };
  "orchestrator.stop": {
    params: { id: string };
    result: { ok: boolean };
  };
  /** 把已结束 worker 的分支合回当前 checkout（面板「合回」按钮 / orchestrator_merge_back）。 */
  "orchestrator.merge": {
    params: { id: string };
    result: {
      merge: {
        repoRoot: string;
        branchName: string;
        targetBranch: string;
        commit: string;
        files: string[];
      };
    };
  };

  // ---- managed background processes ----
  "processes.list": {
    params: Record<string, never>;
    result: { processes: ManagedProcessView[] };
  };
  "processes.start": {
    params: {
      cwd: string;
      command: string;
      name?: string;
      /** Who started it; crash-reaper only touches "agent" processes. */
      owner?: "agent" | "user";
    };
    result: { process: ManagedProcessView };
  };
  "processes.stop": {
    params: { id: string };
    result: { ok: boolean };
  };
  "processes.forceStop": {
    params: { id: string };
    result: { ok: boolean };
  };
  "processes.restart": {
    params: { id: string };
    result: { process: ManagedProcessView | null };
  };
  "processes.remove": {
    params: { id: string };
    result: { ok: boolean };
  };
  "processes.stdin": {
    params: { id: string; input: string };
    result: { ok: boolean };
  };

  // ---- shell-output terminal log ----
  "terminal.list": {
    params: Record<string, never>;
    result: { blocks: TerminalBlock[] };
  };
  "terminal.clear": {
    params: Record<string, never>;
    result: { ok: true };
  };
  "terminal.shellStart": {
    params: { id: string; command: string; cwd?: string | null };
    result: { ok: true };
  };
  "terminal.shellUpdate": {
    params: { id: string; text: string };
    result: { ok: true };
  };
  "terminal.shellFinish": {
    params: { id: string; text?: string; status?: TerminalBlockStatus };
    result: { ok: boolean };
  };

  // ---- agent sessions ----
  "agent.create": {
    params: {
      cwd: string;
      command: AgentCommandDto;
      provider?: string;
      modelId?: string;
      thinkingLevel?: string;
      toolNames?: string[];
      agentMode?: AgentModeDto;
      toolPreset?: ToolPresetDto;
    };
    result: { sessionId: string };
  };
  "agent.ensure": {
    params: {
      sessionId: string;
      filePath: string;
      cwd: string;
      toolNames?: string[];
      agentMode?: AgentModeDto;
      toolPreset?: ToolPresetDto;
    };
    result: { sessionId: string; live: boolean };
  };
  /**
   * 只建会话、不派发 prompt：新标签页切到协作时先把 sessionId 要到手，
   * 免得黑板 / 派活 / 事件流在第一条消息之前无处可落。
   */
  "session.reserve": {
    params: { cwd: string };
    result: { sessionId: string; cwd: string; sessionFile: string | null };
  };
  /**
   * 活会话清单：面板判断「主 Agent 在不在跑」的快照来源。
   *
   * 为什么需要它：agents 主题只在会话 start/stop 时广播，**订阅那一刻 Host 不补快照**。
   * 页面在一轮已经开跑之后才打开时，那一次广播早就过去了，浏览器永远等不到 ——
   * 底部状态条于是停在「没人在跑」，明明那边正在干活。推送流（/api/agents/events）
   * 的补首帧与 /api/agents 的快照都走这一个方法，两处读同一份真相。
   */
  "session.list": {
    params: Record<string, never>;
    result: { sessions: string[] };
  };
  "agent.command": {
    params: { sessionId: string; command: AgentCommandDto };
    result: { data: unknown };
  };
  "agent.state": {
    params: { sessionId: string; peek?: boolean };
    result: { running: boolean; state?: AgentLiveState };
  };
  "agent.keepAlive": {
    params: { sessionId: string };
    /**
     * streamSeq / lastDeliveredSeq / running 是订阅体检用的：客户端拿它们和
     * 「自己真正收到的最后一条」对比，就能发现订阅已被 host 摘掉（或水位虚高）
     * 并就地重建。老 host 不回这几个字段时按"无法判断"处理。
     */
    result: {
      ok: true;
      streamSeq?: number;
      lastDeliveredSeq?: number;
      running?: boolean;
    };
  };
  "agent.destroy": {
    params: { sessionId: string };
    result: { ok: true };
  };
  "agent.subscribe": {
    params: { sessionId: string; fromSeq?: number };
    result: { subscriptionId: string; lastSeq: number; running: boolean };
  };
  "agent.unsubscribe": {
    params: { subscriptionId: string };
    result: { ok: true };
  };
  "agent.reloadResources": {
    params: { cwd?: string };
    result: { reloaded: number };
  };
  "agent.updateCodemode": {
    params: { enabled: boolean; mode?: "on" | "only"; maxWorkers?: number };
    result: { updated: number };
  };

  /** 直接调一个 MCP 工具（Host 自身功能复用侧件时用，不经过模型）。 */
  "mcp.callTool": {
    params: {
      serverId: string;
      name: string;
      arguments?: Record<string, unknown>;
      cwd?: string;
    };
    result: { content: unknown; isError: boolean };
  };
  // ---- MCP management (connections and OAuth live only in the host) ----
  "mcp.probe": {
    params: {
      cwd?: string;
      serverId?: string;
      scope?: McpScope;
      connection?: McpConnectionConfig;
    };
    result: McpConnectionReport;
  };
  "mcp.resources": {
    params: McpServerRef;
    result: {
      toolsCount: number;
      resources: McpConnectionReport["resources"];
      resourceTemplates: McpConnectionReport["resourceTemplates"];
    };
  };
  "mcp.readResource": {
    params: McpServerRef & { uri: string };
    result: McpResourceReadResult;
  };
  "mcp.authStatus": {
    params: McpServerRef;
    result: McpAuthState;
  };
  "mcp.login": {
    params: McpServerRef;
    result: { loginId: string; authorizationUrl: string };
  };
  "mcp.cancelLogin": {
    params: { loginId: string };
    result: { ok: boolean };
  };
  "mcp.logout": {
    params: McpServerRef;
    result: { ok: boolean };
  };
  "mcp.refreshAuth": {
    params: McpServerRef;
    result: McpAuthState;
  };
  "mcp.loginStatus": {
    params: { loginId: string };
    result: { login: McpPendingLogin | null };
  };

  // ---- auxiliary models (image generation / structured decisions) ----
  "models.auxCatalogue": {
    params: Record<string, never>;
    result: AuxModelCatalogue;
  };
  "models.auxConfig": {
    params: Record<string, never>;
    result: AuxModelConfig;
  };
  "models.setAuxConfig": {
    params: {
      image?: AuxModelSelection | null;
      decision?: AuxModelSelection | null;
    };
    result: AuxModelConfig;
  };
  "image.generate": {
    params: { prompt: string; model?: AuxModelSelection };
    result: ImageGenerationReport;
  };
  "decision.classify": {
    params: {
      state: Record<string, unknown>;
      questions: DecisionQuestion[];
      model?: AuxModelSelection;
    };
    result: DecisionReport;
  };

  // ---- sub-agents ----
  "subagents.list": {
    params: Record<string, never>;
    result: { agents: SubagentView[]; pools?: Record<string, SubagentPoolBudget> };
  };
  "subagents.stop": {
    params: { id: string };
    result: { ok: boolean };
  };
  /** 回收一条已收尾子 Agent 的明细（运行中的会被拒绝）。 */
  "subagents.reclaim": {
    params: { id: string };
    result: { ok: boolean };
  };
  /** 钉住保留：只有 resident 的终态记录不参与自动回收。 */
  "subagents.resident": {
    params: { id: string; resident: boolean };
    result: { ok: boolean };
  };
  /** 人从面板派一个子 Agent（不 await 完成，进度走 subagents SSE）。 */
  "subagents.spawn": {
    params: { sessionId: string; cwd: string; name: string; task: string };
    result: { started: boolean };
  };

  // ---- 驻场 Agent 卡片（只读；Host 未启用时回 { enabled: false }）----
  "superagent.overview": {
    /**
     * `sessionId` 是**这张卡片挂在哪个会话上**：派活与研判都拿它当父会话。
     * 不传就退到「根会话 → 第一个活会话」——多会话并行时会挑错，所以 UI 应当传。
     */
    params: { mode?: "off" | "observe" | "auto"; paused?: boolean; sessionId?: string };
    result: import("./domains/superagent.ts").SuperagentCardResult;
  };
  /**
   * 暂停/恢复。只挡派工、投递、回写与新 Eval；Source 继续记录事件，正在跑的 turn 不中断。
   * 未启用时回 `{ enabled: false }`（不是错误）。
   */
  "superagent.pause": {
    params: { paused: boolean; sessionId?: string };
    result: { enabled: false } | { enabled: true; paused: boolean };
  };

  // ---- 无进展看门狗（只读，纯程序层观测，绝不参与模型调用）----
  "watchdog.status": {
    /**
     * `locale` 只决定 Host 造的那几句人话（结论条 / 疑似阻塞点 / 通知）的语言，
     * 不影响任何判定与阈值。缺省时 Host 回中文（老客户端行为不变）。
     */
    params: { locale?: string };
    result: WatchdogSnapshot;
  };
  /**
   * 运行期调整停滞阈值（UI 下拉框 15/30/60/90 秒）。
   * 只改 Host 内存配置，返回最新配置视图；不重建定时器、不碰模型。
   */
  "watchdog.configure": {
    params: { stallMs: number };
    result: WatchdogConfigView;
  };
  /** 单个任务的只读查询：`get_task_status(task_id)`。 */
  "watchdog.task": {
    params: { taskId: string };
    result: { task: WatchdogTaskView | null };
  };

  // ---- 外壳层的 HTTP 路由（P1-4：拆掉 Next server 之后唯一的传输层）----
  /**
   * 把一条 `/api/...` 请求交给 Host 内已加载的路由（`app/api/**\/route.ts`）。
   *
   * 返回两种形态：
   *   - `bodyBase64`：普通响应，已整体读好；
   *   - `streamId`：流式响应（SSE），后续内容以 `api.stream` 事件推过来。
   * 走到这里的原因：桌面端没有 HTTP 监听（零内部端口），renderer 的
   * `fetch("/api/…")` 由 Electron `protocol.handle` 接住再转发到这里。
   */
  "api.request": {
    params: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      bodyBase64?: string | null;
    };
    result: {
      status: number;
      headers: Record<string, string>;
      bodyBase64?: string;
      streamId?: string;
    };
  };
  /** 关闭一条流式响应（renderer 取消订阅 / 窗口关闭）。幂等。 */
  "api.stream.close": {
    params: { streamId: string };
    result: { ok: boolean };
  };
  /**
   * 人工介入：向该会话的待处理队列注入一条指令，并立刻重置看门狗告警。
   * 复用既有 steer / prompt / follow-up 队列，不新增任何模型直连。
   */
  "agent.intervene": {
    params: { sessionId: string; actionType: InterventionActionType; locale?: string };
    result: InterventionResult;
  };

  // ---- workspace health / guard switches ----
  /**
   * 工作区健康：会话锁 / 只读态 / 心跳 / 收尾守卫开关 / worker 状态行。
   *
   * 为什么由 Host 算而不是渲染层算：锁的持有者通常就是 **Host 进程**（开会话时抢的锁），
   * 拿别人的 pid 去比会天天误报只读。
   */
  "session.health": {
    /**
     * sessionId 可选：同一个 Host 里并存多个会话时，光比 pid 会让它们互相放行。
     * 不传就保持旧的「同 pid 放行」—— 老前端不带这个参数，不能因此变成只读。
     */
    params: { cwd: string; sessionId?: string };
    result: SessionHealth;
  };
  /**
   * worker 自己写一行状态（`working: 接手 …` / `blocked: …`）。
   * 面板的徽标读的就是它落的文件（见 agent-host/crew-status-log.ts）。
   */
  "crew.status": {
    params: { cwd: string; agentId: string; line: string };
    result: { ok: boolean; path?: string; reason?: string };
  };
  /** 收尾守卫总开关：守卫读的是 Host 进程的 PIFORGE_TURNEND_GUARD，开关就必须落在 Host。 */
  "guard.flag": {
    params: { enabled: boolean };
    result: { enabled: boolean };
  };

  // ---- development environment probes ----
  "env.probe": {
    params: { refresh?: boolean };
    result: DevEnvironmentReport;
  };

  // ---- persisted large tool outputs (files owned by the host) ----
  "toolOutput.read": {
    params: { file: string; offset?: number; limit?: number };
    result: ToolOutputPageDto;
  };

  // ---- session branches (tree already exists in the JSONL) ----
  // ---- Herdr agent fleet ----
  "herdr.list": {
    params: Record<string, never>;
    result: { agents: HerdrAgentView[] };
  };
  "herdr.spawn": {
    params: { name: string; task: string; cwd: string; parentSessionId?: string; timeoutMs?: number };
    result: { agent: HerdrAgentView };
  };
  "herdr.stop": {
    params: { id: string };
    result: { ok: boolean };
  };

  // ---- collab board (多 agent 共用黑板；子会话/舰队/worker 都折到父会话) ----
  "board.read": {
    params: { sessionId: string; since?: number; limit?: number };
    result: {
      sessionId: string;
      head: number;
      entries: Array<{
        seq: number;
        at: number;
        author: { id: string; name: string; role: string };
        kind: string;
        text: string;
        refs?: string[];
      }>;
    };
  };

  /** 人从面板往黑板写一条；作者角色由 Host 写成 user。 */
  "board.post": {
    params: {
      sessionId: string;
      text: string;
      kind?: string;
      refs?: string[];
      name?: string;
      /** 人贴的图片/文件：[{kind, path, name, size}]，只传路径不传内容。 */
      attachments?: { kind: string; path: string; name: string; size?: number }[];
    };
    result: {
      entry: {
        seq: number;
        at: number;
        author: { id: string; name: string; role: string };
        kind: string;
        text: string;
        refs?: string[];
        attachments?: { kind: string; path: string; name: string; size?: number }[];
      };
      head: number;
    };
  };

  /**
   * 人审门批复（协作面板的按钮走这条）。Host 是 .pi 的唯一写者，UI 只发决定。
   * 拒绝却没给 feedback 时 Host 直接报错 —— 没有理由的打回等于让 worker 再猜一次。
   */
  /** loop 的只读快照：迭代账本 + 每任务最近一轮（含匹配到的技能名）。 */
  "loop.status": {
    params: { cwd: string };
    result: {
      iteration: {
        current: {
          id: string;
          requirement: string;
          startedAt: number;
          finishedAt: number | null;
          outcome: string | null;
          verified: number;
          total: number;
          inheritance: string;
        } | null;
        history: Array<{ id: string; requirement: string; outcome: string | null; verified: number; total: number }>;
      };
      tasks: Array<{
        taskId: string;
        rounds: number;
        lastEvent: string | null;
        lastOk: boolean | null;
        lastFingerprint: string | null;
        skills: string[];
      }>;
    };
  };

  "loop.decide": {
    params: { cwd: string; taskId: string; decision: "approve" | "reject"; feedback?: string; sessionId?: string };
    result: { ok: boolean; text: string; taskId: string; decision: string; wasPending: boolean };
  };

  /** 关掉账本里开着的那一轮（手动停止 Loop）。 */
  "loop.abort": {
    params: { cwd: string };
    result: { ok: boolean };
  };

  // ---- fleet agent profiles (persistent, manually managed) ----
  "fleet.list": {
    params: Record<string, never>;
    result: { profiles: FleetAgentProfile[]; agents: HerdrAgentView[] };
  };
  "fleet.save": {
    params: { profile: FleetProfileInput };
    result: { profile: FleetAgentProfile };
  };
  "fleet.delete": {
    params: { id: string };
    result: { ok: boolean };
  };
  "fleet.import": {
    params: { payload: unknown };
    result: { profiles: FleetAgentProfile[] };
  };
  "fleet.wake": {
    params: { id: string; cwd?: string; parentSessionId?: string };
    result: { agent: HerdrAgentView };
  };
  // ---- 跨机 Fabric：配对设备、派活、对账、清理 ----
  "fabric.snapshot": { params: Record<string, never>; result: Record<string, unknown> };
  "fabric.pair": {
    params: {
      nodeId: string;
      publicKey: string;
      name: string;
      address: string;
      port: number;
      grants: string;
      sas?: string;
    };
    result: Record<string, unknown>;
  };
  "fabric.unpair": { params: { nodeId: string }; result: { removed: boolean } };
  "fabric.discover": { params: { wantNode: string }; result: { address: string | null } };
  "fabric.scan": {
    params: { force?: boolean };
    result: {
      devices: Array<{ nodeId: string; shortId: string; tcpPort: number; appVersion: string; address: string }>;
    };
  };
  "fabric.setDiscoverable": { params: { enabled: boolean }; result: { discoverable: boolean } };
  "fabric.setDiscoveryTargets": { params: { targets: unknown }; result: { targets: string[] } };
  "fabric.pairNearby": {
    params: { nodeId: string; name?: string };
    result: Record<string, unknown>;
  };
  "fabric.dispatch": {
    params: {
      prompt: string;
      estimatedMs: number;
      deadlineClass: string;
      labels?: string[];
      workspaceHint?: string;
      pin?: string;
      /** 保留续跑会话（对端支持 fabric.continue.v1 时才真的保留）。 */
      continuable?: boolean;
    };
    result: Record<string, unknown>;
  };
  /** 在已派出的会话上补一句话继续干（跨机复杂任务的循环入口）。 */
  "fabric.followup": {
    params: { prompt: string; sessionId?: string; taskId?: string; deadlineClass?: string };
    result: Record<string, unknown>;
  };
  /** 主动释放远端续跑会话，不等 TTL。 */
  "fabric.closeSession": { params: { sessionId: string }; result: Record<string, unknown> };
  "fabric.pending": { params: Record<string, never>; result: Record<string, unknown> };
  "fabric.requestPair": {
    params: { address: string; port: number; name?: string };
    result: Record<string, unknown>;
  };
  "fabric.confirmPair": {
    params: { nodeId: string; accept: boolean; grants?: string; name?: string };
    result: Record<string, unknown>;
  };
  "fabric.diff": { params: { taskId: string }; result: Record<string, unknown> };
  "fabric.resolvePair": { params: Record<string, never>; result: Record<string, unknown> };
  "fabric.applyDiff": {
    params: { taskId: string; repo?: string; dryRun?: boolean };
    result: Record<string, unknown>;
  };
  "fabric.reconcile": { params: Record<string, never>; result: Record<string, unknown> };
  "fabric.sweep": { params: Record<string, never>; result: Record<string, unknown> };
  /** 本机用户中断一个正在替对端跑的入站任务。 */
  "fabric.cancelInbound": { params: { taskId: string }; result: Record<string, unknown> };
  "fleet.message": {
    params: { id: string; message: string };
    result: { ok: boolean; agent: HerdrAgentView; text: string };
  };

  // ---- Host-owned workspace / Git worktree clone ----
  "workspace.cloneSession": {
    params: {
      sessionId: string;
      sessionFile: string;
      sourceCwd: string;
      targetCwd: string;
      branchName?: string;
      name?: string;
    };
    result: {
      success: true;
      sessionId: string;
      sessionFile: string;
      workspace: { mode: "worktree"; cwd: string; branchName: string };
      worktree: {
        repoRoot: string;
        gitDir: string;
        head: string;
        branchOwnerToken: string;
        ownerMarkerPath?: string;
        ownerToken?: string;
      };
    };
  };

  "sessions.getBranches": {
    params: { sessionId: string; filePath?: string };
    result: SessionBranches;
  };
  "sessions.switchBranch": {
    params: { sessionId: string; filePath?: string; leafId: string | null };
    result: SessionBranchSwitchResult;
  };

  // ---- session metadata / mutation ----
  "sessions.locate": {
    params: { sessionId: string };
    result: { filePath: string | null; live: boolean };
  };
  "sessions.state": {
    params: { sessionId: string };
    result: {
      running: boolean;
      state?: AgentLiveState;
      liveHeader?: SessionLiveHeader;
    };
  };
  "sessions.rename": {
    params: { sessionId: string; filePath: string; name: string };
    result: { ok: true };
  };
  "sessions.delete": {
    params: { sessionId: string; filePath: string };
    result: { ok: true };
  };

  // ---- files (authorization lives in the host; bytes stay in Next) ----
  "files.allowedRoots": {
    params: Record<string, never>;
    result: { roots: string[] };
  };
  "files.authorize": {
    params: { path: string; op: "read" | "write" | "list"; scope?: string };
    result: { realPath: string };
  };
  /** 登记一个允许根（新建/加入侧栏的项目）；立即清掉 roots 缓存。 */
  "files.addRoot": {
    params: { cwd: string };
    result: { cwd: string };
  };
  /** 上报「当前项目」：项目隔离（默认关）开启时它就是唯一放行的目录。 */
  "files.setScope": {
    params: { cwd: string | null };
    result: { cwd: string | null };
  };
  "files.applyCode": {
    params: { path: string; content: string; mode: "overwrite" | "append" };
    result: { path: string; mode: "overwrite" | "append"; bytes: number };
  };

  // ---- browser bridge ----
  "browser.poll": {
    params: Record<string, never>;
    result: { connected: boolean; commands: BrowserCommand[] };
  };
  "browser.pushSnapshot": {
    params: { snapshot: Partial<BrowserPageSnapshot> };
    result: { ok: true };
  };
  "browser.resolveCommand": {
    params: { result: BrowserCommandResult };
    result: { ok: true };
  };

  // ---- trust ----
  "trust.evaluate": {
    params: { cwd: string; forceTrusted?: boolean };
    result: TrustGateResult;
  };
  "trust.apply": {
    params: { cwd: string; optionId: TrustOptionId };
    result: { success: true; trusted: boolean; persisted: boolean };
  };

  // ---- long-term memory ----
  "memory.health": {
    params: Record<string, never>;
    result: MemoryHealth;
  };
  "memory.recall": {
    params: { cwd: string; q: string; limit?: number };
    result: { hits: RecallHit[] };
  };
  "memory.remember": {
    params: {
      cwd: string;
      content: string;
      type?: MemoryType;
      concepts?: string[];
      files?: string[];
    };
    result: { id: string; type: MemoryType };
  };
  "memory.forget": {
    params: {
      cwd: string;
      memoryIds?: string[];
      observationIds?: string[];
    };
    result: { deleted: number };
  };
  "memory.stats": {
    params: { cwd: string };
    result: MemoryStats;
  };

  // ---- models ----
  "models.refresh": {
    params: Record<string, never>;
    result: { sessions: number };
  };
}

export type MethodName = keyof AgentHostMethods;
export type Params<M extends MethodName> = AgentHostMethods[M]["params"];
export type Result<M extends MethodName> = AgentHostMethods[M]["result"];

/**
 * Guard used by the host to reject unknown methods before dispatch. Keep it
 * in sync with the implementations in `agent-host/`.
 */
export const IMPLEMENTED_HOST_METHODS = [
  "host.health",
  "host.shutdown",
  "host.subscribe",
  "host.unsubscribe",
  "host.transport",
  "models.providers.list",
  "models.providers.save",
  "models.providers.remove",
  "plugins.list",
  "plugins.setEnabled",
  "plugins.reload",
  "orchestrator.spawn",
  "orchestrator.list",
  "orchestrator.stop",
  "orchestrator.merge",
  "processes.list",
  "processes.start",
  "processes.stop",
  "processes.forceStop",
  "processes.restart",
  "processes.remove",
  "processes.stdin",
  "terminal.list",
  "terminal.clear",
  "terminal.shellStart",
  "terminal.shellUpdate",
  "terminal.shellFinish",
  "agent.create",
  "agent.ensure",
  "session.reserve",
  "agent.command",
  "agent.state",
  "agent.keepAlive",
  "agent.destroy",
  "agent.subscribe",
  "agent.unsubscribe",
  "agent.reloadResources",
  "agent.updateCodemode",
  "mcp.callTool",
  "mcp.probe",
  "mcp.resources",
  "mcp.readResource",
  "mcp.authStatus",
  "mcp.login",
  "mcp.cancelLogin",
  "mcp.logout",
  "mcp.refreshAuth",
  "mcp.loginStatus",
  "models.auxCatalogue",
  "models.auxConfig",
  "models.setAuxConfig",
  "image.generate",
  "decision.classify",
  "subagents.list",
  "subagents.stop",
  "subagents.spawn",
  "subagents.reclaim",
  "subagents.resident",
  "session.health",
  "guard.flag",
  "env.probe",
  "toolOutput.read",
  "sessions.getBranches",
  "sessions.switchBranch",
  "workspace.cloneSession",
  "herdr.list",
  "herdr.spawn",
  "herdr.stop",
  "board.read",
  "board.post",
  "loop.decide",
  "loop.abort",
  "loop.status",
  "fleet.list",
  "fleet.save",
  "fleet.delete",
  "fleet.import",
  "fleet.wake",
  "fleet.message",
  "fabric.snapshot",
  "fabric.pair",
  "fabric.unpair",
  "fabric.discover",
  "fabric.scan",
  "fabric.setDiscoverable",
  "fabric.setDiscoveryTargets",
  "fabric.pairNearby",
  "fabric.dispatch",
  "fabric.pending",
  "fabric.requestPair",
  "fabric.confirmPair",
  "fabric.diff",
  "fabric.resolvePair",
  "fabric.applyDiff",
  "fabric.reconcile",
  "fabric.sweep",
  "fabric.cancelInbound",
  "fabric.followup",
  "fabric.closeSession",
  "sessions.locate",
  "sessions.state",
  "sessions.rename",
  "sessions.delete",
  "files.allowedRoots",
  "files.addRoot",
  "files.authorize",
  "files.setScope",
  "files.applyCode",
  "browser.poll",
  "browser.pushSnapshot",
  "browser.resolveCommand",
  "trust.evaluate",
  "trust.apply",
  "memory.health",
  "memory.recall",
  "memory.remember",
  "memory.forget",
  "memory.stats",
  "models.refresh",
  "superagent.overview",
  "superagent.pause",
  "watchdog.status",
  "watchdog.configure",
  "watchdog.task",
  "agent.intervene",
  "api.request",
  "api.stream.close",
] as const satisfies readonly MethodName[];
