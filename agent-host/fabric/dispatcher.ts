/**
 * 派活调度：把「选机器 -> 推输入 -> 交给对端跑 -> 取回结果」串成一条链。
 *
 * 所有对外副作用都从这里过，好处是「谁派的活、改了什么、跑没跑完」只有一处可查，
 * 也让单测可以注入假链路，不必真的起两台机器。
 */
import {
  FABRIC_DEADLINE_MS,
  FABRIC_TOOLS_BY_GRANT,
  type FabricProgressNote,
  grantAllows,
  type FabricDeadlineClass,
  type FabricFeature,
  type FabricGrant,
  type FabricPeer,
  sanitizeBoardHandoff,
  type FabricBoardEntry,
} from "../../contract/domains/fabric.ts";
import { boardPromptPrefix, remoteBoardTail } from "./board-bridge.ts";
import {
  ArtifactStore,
  isArtifactRef,
  type ArtifactRef,
} from "./artifacts.ts";
import {
  REMOTE_MIN_ESTIMATE_MS,
  TaskLedger,
  choosePeer,
  isTerminalState,
  taskIdFor,
  type PeerCandidate,
  type TaskRecord,
} from "./dispatch.ts";
import { FabricPeerConnection, type FabricConnState, type FabricLink } from "./transport.ts";
import { type FabricIdentity } from "./pairing.ts";
import { listPeers, peersStorePath, touchPeer } from "./peer-store.ts";
import { FabricHistory, historyKey } from "./history.ts";
import { cpuLoad, memAvailableMb } from "./host-load.ts";
import { randomBytes } from "node:crypto";

/** 对端上报的运行时状态：不落盘，进 prompt 更是禁区。 */
export interface PeerLoad {
  nodeId: string;
  online: boolean;
  queueDepth: number;
  hbAgeMs: number | null;
  labels: string[];
  /** 对端自报的 CPU 负载 0–1；null = 对端报不出来（Windows 的 loadavg 恒为 0）。 */
  cpuLoad?: number | null;
  memAvailableMb?: number | null;
  /** 这条数据是什么时候测的：视图层靠它判断快照已经过期，别拿旧值当在线。 */
  at?: number;
}

/** 探测超时：peer.status 是个空手道往返，超过 4 秒就是链路死了，不必等 30 秒。 */
export const FABRIC_STATUS_TIMEOUT_MS = 4_000;

export interface RefreshLoadsOptions {
  /** false = 只读常驻连接、不新建（定时探测用）；默认允许现拨一条。 */
  dial?: boolean;
  timeoutMs?: number;
}

/** 一轮远程任务的产物：首轮与续跑共用同一形状。 */
export interface FabricRemoteResult {
  summary: string;
  files?: string[];
  exitCode?: number;
  result?: Buffer;
  /** 改动差异（worktree 才有）；回传成 diff 产物，发起方据此决定合不合。 */
  diff?: Buffer | null;
  /** 续跑会话 id；一次性任务为 null。 */
  sessionId?: string | null;
  /** 远端 agent 这一轮留下的黑板声明（发起方据此并入本机黑板，作者标 remote）。 */
  boardEntries?: FabricBoardEntry[];
}

/** B 侧真正干活的那段代码；接 spawnSubagent 还是别的执行器由调用方决定。 */
export interface FabricRemoteRunner {
  run(input: {
    taskId: string;
    prompt: string;
    workspaceHint: string;
    grant: FabricGrant;
    tools: readonly string[];
    input: Buffer | null;
    signal: AbortSignal;
    /** 真实进度：结构化 code + 参数 + 兜底文案，宿主按 2 秒节流再推给发起方。 */
    onProgress: (note: FabricProgressNote) => void;
    /** 隔离工作区准备好的那一刻回报目录：B 侧面板要说清「到底在哪个目录干活」。 */
    onWorkspace?: (cwd: string) => void;
    /** 本轮跑完保留工作区 + 消息快照，允许后续 followup 接着干。 */
    continuable?: boolean;
    /** 续跑会话 id（continuable 时必填，16 位 hex）。 */
    sessionId?: string;
    /** 发起方机器上的黑板快照：让远端先看见「谁占了什么」再动手。 */
    boardSnapshot?: FabricBoardEntry[];
  }): Promise<FabricRemoteResult>;
  /**
   * 续跑：在同一个会话（工作区 + 消息快照）上再跑一轮。
   * 不支持续跑的执行器可以不实现 —— 发起方按 feature 位判断。
   */
  continue?(input: {
    taskId: string;
    sessionId: string;
    prompt: string;
    grant: FabricGrant;
    tools: readonly string[];
    input: Buffer | null;
    signal: AbortSignal;
    onProgress: (note: FabricProgressNote) => void;
    onWorkspace?: (cwd: string) => void;
  }): Promise<FabricRemoteResult>;
  /** 主动释放一个续跑会话（用户点「收尾」或轮数到顶）。 */
  release?(sessionId: string): Promise<void> | void;
  /** 空闲回收：返回被回收的会话 id。 */
  sweep?(now: number): Promise<string[]> | string[];
  /** 进程退出前释放全部会话，不留半截 worktree。 */
  releaseAll?(): Promise<void> | void;
  /** 这个会话还活着吗（task.status 用来回答「还能不能续跑」）。 */
  hasSession?(sessionId: string): boolean;
}

export interface FabricDispatcherOptions {
  agentDir: string;
  identity: FabricIdentity;
  runner?: FabricRemoteRunner;
  artifacts?: ArtifactStore;
  outbound?: TaskLedger;
  inbound?: TaskLedger;
  /** 建立链路；默认走 dialFabricLink，测试注入内存链路。 */
  connect?: (peer: FabricPeer) => Promise<FabricLink>;
  now?: () => number;
  log?: (message: string) => void;
  /** 本端应用版本，给对端 UI 显示用。 */
  appVersion?: string;
  /** 任务结束时通知发起方（有常驻连接就推事件，没连上就靠它自己来对账）。 */
  notify?: (nodeId: string, frame: Record<string, unknown>) => boolean;
  /**
   * 台账有任何变化（派出 / 接收 / 终态 / 中断）就调一次。
   * 面板靠它立刻重拉快照——之前只有 15 秒轮询，点完「派出」右侧面板要等十几秒才动。
   */
  onTasksChanged?: () => void;
  /**
   * A 侧：读本机会话的黑板尾部，随任务带给对端。
   * 缺省 = 不带快照（对端老版本、或本机没接线），任务语义不变。
   */
  readBoard?: (sessionId: string) => FabricBoardEntry[];
  /** A 侧：把对端回传的声明并入本机会话的黑板。 */
  mergeBoard?: (sessionId: string, entries: FabricBoardEntry[]) => number;
}

export interface SubmitInput {
  prompt: string;
  labels?: string[];
  estimatedMs: number;
  deadlineClass: FabricDeadlineClass;
  grant?: FabricGrant;
  /** 人钉住的那台机器：跳过打分直接给它，忙也排队。 */
  pin?: string | null;
  workspaceHint?: string;
  input?: Buffer | null;
  /**
   * 保留续跑会话：跑完不回收工作区，后续可以 followup 接着干。
   * 对端不支持 fabric.continue.v1 时自动降级成一次性任务（不会派失败）。
   */
  continuable?: boolean;
  /**
   * 发起方会话 id：决定「带哪块黑板过去」。缺省 = 这次派活不共享黑板。
   * 派活方（dispatch_remote）从 ctx 取，不让模型自报 —— 报错就会把别人的黑板内容带出去。
   */
  boardSession?: string;
}

export type SubmitResult =
  | {
      ok: true;
      taskId: string;
      peerId: string;
      reason: string;
      /** 续跑会话 id；null / 缺省 = 这是一次性任务。 */
      sessionId?: string | null;
    }
  | { ok: false; code: string; reason: string };

/** 续跑：在已派出的会话上补一句话继续干。 */
export interface FollowupInput {
  /** 优先用会话 id；只给 taskId 时按原始任务反查会话。 */
  sessionId?: string;
  taskId?: string;
  prompt: string;
  deadlineClass?: FabricDeadlineClass;
}

export type FollowupResult =
  | {
      ok: true;
      taskId: string;
      sessionId: string;
      peerId: string;
      attempt: number;
      reason: string;
    }
  | { ok: false; code: string; reason: string };

const LABEL_MAX = 8;
const LABEL_CHARS = 24;

export function sanitizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const labels = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item && item.length <= LABEL_CHARS);
  return [...new Set(labels)].slice(0, LABEL_MAX);
}

export class FabricDispatcher {
  readonly artifacts: ArtifactStore;
  /** 派出任务的「黑板归属」：task_done 回来时按它并入本机黑板。 */
  private readonly boardSessionByTask = new Map<string, string>();
  readonly outbound: TaskLedger;
  readonly inbound: TaskLedger;
  private readonly options: FabricDispatcherOptions;
  private readonly links = new Map<string, FabricLink>();
  private readonly loads = new Map<string, PeerLoad>();
  /** 常驻连接：配对即连，不手动取消就一直连着（指数退避，永不放弃）。 */
  private readonly connections = new Map<string, FabricPeerConnection>();
  private readonly inflight = new Map<string, AbortController>();

  private historyStore: FabricHistory | null = null;
  /** taskId -> 历史标签键：任务落终态时才知道耗时，靠这张表把两边对上。 */
  private readonly historyKeyByTask = new Map<string, string>();

  private history(): FabricHistory {
    this.historyStore ??= new FabricHistory(this.options.agentDir);
    return this.historyStore;
  }

  /** 任务终态时写一条历史；没有标签键就不记（测试注入的假任务没有标签）。 */
  private recordOutcome(taskId: string, ok: boolean): void {
    const key = this.historyKeyByTask.get(taskId);
    this.historyKeyByTask.delete(taskId);
    if (!key) return;
    const startedAt = this.outbound.get(taskId)?.startedAt ?? null;
    const duration = startedAt === null ? 0 : Math.max(0, this.now() - startedAt);
    this.history().record(key, duration, ok, this.now());
  }

  constructor(options: FabricDispatcherOptions) {
    this.options = options;
    this.artifacts = options.artifacts ?? new ArtifactStore(options.agentDir);
    this.outbound = options.outbound ?? new TaskLedger(options.agentDir, "outbound");
    this.inbound = options.inbound ?? new TaskLedger(options.agentDir, "inbound");
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** 已配对的机器从这里进；连接失败只记日志，不抛（断线是常态，不是异常）。 */
  private async linkFor(
    peer: FabricPeer,
    options: { dial?: boolean } = {},
  ): Promise<FabricLink | null> {
    // 常驻连接优先：它自己负责重连，这里不要另开一条（否则两台机器之间会堆连接）。
    const persistent = this.connections.get(peer.nodeId)?.current();
    if (persistent?.connected) {
      this.links.set(peer.nodeId, persistent);
      return persistent;
    }
    const existing = this.links.get(peer.nodeId);
    if (existing?.connected) return existing;
    // 定时探测不现拨：断线期间由 FabricPeerConnection 自己退避重连，
    // 每轮探测再各拨一次只会把对端刷成一堆半开连接。
    if (options.dial === false) return null;
    try {
      const connect =
        this.options.connect ??
        (async (target: FabricPeer) => {
          const { dialFabricLink } = await import("./transport.ts");
          return dialFabricLink({
            identity: this.options.identity,
            peer: { nodeId: target.nodeId, address: target.address, port: target.port },
            appVersion: this.options.appVersion ?? "",
            log: this.options.log,
          });
        });
      const link = await connect(peer);
      this.links.set(peer.nodeId, link);
      return link;
    } catch (error) {
      this.options.log?.(
        `fabric connect failed (${peer.nodeId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      this.links.delete(peer.nodeId);
      return null;
    }
  }

  /** 刷新每台机器「在不在 / 忙不忙 / 会什么」——这些信息只在宿主内存里。 */
  async refreshLoads(
    peers = listPeers(this.options.agentDir),
    options: RefreshLoadsOptions = {},
  ): Promise<PeerLoad[]> {
    // 并行探测：串行时一台掉线机器（每次握手超时 5 秒）能把整轮刷新拖到几十秒。
    return Promise.all(peers.map((peer) => this.probePeer(peer, options)));
  }

  /**
   * 探一台机器。
   *
   * 失败也要写回一条 offline：以前失败只是跳过，快照里上一次的 online 就一直留着，
   * 面板于是永远显示「在线」——掉线看不出来是最难查的那种假状态。
   */
  private async probePeer(peer: FabricPeer, options: RefreshLoadsOptions): Promise<PeerLoad> {
    const timeoutMs = options.timeoutMs ?? FABRIC_STATUS_TIMEOUT_MS;
    const link = await this.linkFor(peer, { dial: options.dial !== false });
    if (!link) return this.markOffline(peer.nodeId);
    try {
      const raw = (await link.call("peer.status", {}, timeoutMs)) as Record<string, unknown>;
      const load: PeerLoad = {
        nodeId: peer.nodeId,
        online: raw.online !== false,
        queueDepth: typeof raw.queueDepth === "number" ? raw.queueDepth : 0,
        hbAgeMs: typeof raw.hbAgeMs === "number" ? raw.hbAgeMs : 0,
        labels: sanitizeLabels(raw.labels),
        cpuLoad: typeof raw.cpuLoad === "number" ? raw.cpuLoad : null,
        memAvailableMb: typeof raw.memAvailableMb === "number" ? raw.memAvailableMb : null,
        at: this.now(),
      };
      this.loads.set(peer.nodeId, load);
      touchPeer(this.options.agentDir, peer.nodeId, this.now());
      return load;
    } catch {
      // 探测失败多半是链路已经死了（对端休眠 / 换网 / 进程重启）：
      // 关掉这条连接，常驻连接的 500ms 巡检就会看到断开并重新退避重连。
      link.close();
      this.links.delete(peer.nodeId);
      return this.markOffline(peer.nodeId);
    }
  }

  private markOffline(nodeId: string): PeerLoad {
    const load: PeerLoad = {
      nodeId,
      online: false,
      queueDepth: 9,
      hbAgeMs: null,
      labels: [],
      at: this.now(),
    };
    this.loads.set(nodeId, load);
    return load;
  }

  candidates(loads: readonly PeerLoad[], peers = listPeers(this.options.agentDir)): PeerCandidate[] {
    return loads.map((load) => {
      const peer = peers.find((item) => item.nodeId === load.nodeId);
      return {
        nodeId: load.nodeId,
        name: peer?.name ?? load.nodeId,
        online: load.online,
        hbAgeMs: load.hbAgeMs,
        queueDepth: load.queueDepth,
        labels: load.labels,
        grants: peer?.grants ?? "read-only",
        cpuLoad: load.cpuLoad ?? null,
        historyP50Ms: this.history().p50(load.labels),
      };
    });
  }

  /** 派活：选机器 -> 存输入 -> 记账 -> 发给对端。 */
  async submit(input: SubmitInput): Promise<SubmitResult> {
    // 先在本地判一次「值不值得派」：连都不该连，省一次心跳和一次失败日志。
    if (!(input.estimatedMs >= REMOTE_MIN_ESTIMATE_MS)) {
      return {
        ok: false,
        code: "E_LOCAL_FASTER",
        reason: `预计 ${input.estimatedMs}ms < ${REMOTE_MIN_ESTIMATE_MS}ms，本地跑更快`,
      };
    }
    const peers = listPeers(this.options.agentDir);
    const loads = await this.refreshLoads(peers);
    const needLabels = sanitizeLabels(input.labels ?? []);
    const decision = choosePeer(this.candidates(loads, peers), {
      labels: needLabels,
      estimatedMs: input.estimatedMs,
      grant: input.grant,
      pin: input.pin ?? null,
    });
    if (decision.ok === false) {
      return { ok: false, code: decision.code, reason: decision.reason };
    }
    const peer = peers.find((item) => item.nodeId === decision.peerId);
    if (!peer) return { ok: false, code: "E_PEER_UNKNOWN", reason: "peer record disappeared" };
    const inputRef = input.input ? this.artifacts.put(input.input, "input") : null;
    // 续跑会话只有对端声明支持时才保留；老对端自动降级成一次性任务。
    const continuable = input.continuable === true && peer.features.includes("fabric.continue.v1");
    const sessionId = continuable ? randomBytes(8).toString("hex") : "";
    const taskId = taskIdFor({
      prompt: input.prompt,
      deadlineClass: input.deadlineClass,
      inputSha256: inputRef?.sha256 ?? null,
    });
    this.historyKeyByTask.set(taskId, historyKey(needLabels));
    const record = this.outbound.create({
      taskId,
      peerId: peer.nodeId,
      deadlineClass: input.deadlineClass,
      workspaceHint: input.workspaceHint ?? "",
      prompt: input.prompt,
      inputRef,
      ...(sessionId ? { sessionId } : {}),
      now: this.now(),
    });
    if (record.state === "done" || record.state === "running") {
      return { ok: true, taskId, peerId: peer.nodeId, reason: "already dispatched (idempotent)" };
    }
    const link = await this.linkFor(peer);
    if (!link) return { ok: false, code: "E_PEER_OFFLINE", reason: `${peer.name} 连不上` };
    try {
      // 先完整推送输入再开工（Q7 选 A）：失败语义唯一确定，「B 上没开始就丢弃」。
      if (inputRef && input.input) {
        await link.call("artifact.put", {
          sha256: inputRef.sha256,
          len: inputRef.len,
          kind: inputRef.kind,
          data: input.input.toString("base64"),
        });
      }
      /**
       * 黑板交接（单向快照 + 交付回传）：只在对端声明了 fabric.board.v1 时才带，
       * 老对端收到未知字段会原样忽略，但少发一个字段就少一次版本风险。
       */
      const boardSession = input.boardSession?.trim() ?? "";
      const boardSnapshot =
        boardSession && peer.features.includes("fabric.board.v1") && this.options.readBoard
          ? sanitizeBoardHandoff(this.options.readBoard(boardSession))
          : [];
      if (boardSession) this.boardSessionByTask.set(taskId, boardSession);
      await link.call("task.submit", {
        taskId,
        prompt: input.prompt,
        deadlineClass: input.deadlineClass,
        grant: peer.grants,
        workspaceHint: input.workspaceHint ?? "",
        inputRef,
        ...(sessionId ? { continuable: true, sessionId } : {}),
        ...(boardSnapshot.length > 0 ? { boardSnapshot } : {}),
      });
      // 对端可能在我们收到应答之前就跑完并推了 task_done（本地任务只有几十毫秒），
      // 所以这里只能「往前推」：已经是终态就不要再改，否则会把 done 覆盖成 accepted。
      this.advance(taskId, { state: "accepted" });
      return {
        ok: true,
        taskId,
        peerId: peer.nodeId,
        reason: decision.reason,
        ...(sessionId ? { sessionId } : {}),
      };
    } catch (error) {
      this.advance(taskId, {
        state: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, code: "E_DISPATCH_FAILED", reason: "投递失败（任务已记账，可重试同一 taskId）" };
    }
  }

  /**
   * 对账：先把超时的判 lost，再向对端要状态。
   * 断线期间对端可能已经干完了——所以「问」永远优先于「重派」。
   */
  async reconcile(): Promise<{ lost: string[]; done: string[] }> {
    const { lost } = this.outbound.reconcile(this.now());
    const done: string[] = [];
    const peers = listPeers(this.options.agentDir);
    for (const record of this.outbound.list()) {
      if (record.state === "done" || record.state === "failed" || record.state === "lost") continue;
      const peer = peers.find((item) => item.nodeId === record.peerId);
      if (!peer) continue;
      const link = await this.linkFor(peer);
      if (!link) continue;
      try {
        const status = (await link.call("task.status", { taskId: record.taskId })) as Record<string, unknown>;
        const state = typeof status.state === "string" ? status.state : "";
        if (state === "done") {
          // 先拉字节（结果是给人看的东西），拉不到就保留引用待按需再取。
          const resultRef = await this.pullResult(link, record, status);
          this.outbound.update(
            record.taskId,
            {
              state: "done",
              resultRef,
              summary: typeof status.summary === "string" ? status.summary : "",
              files: Array.isArray(status.files)
                ? status.files.filter((item): item is string => typeof item === "string")
                : [],
              exitCode: typeof status.exitCode === "number" ? status.exitCode : null,
            },
            this.now(),
          );
          this.recordOutcome(record.taskId, true);
          done.push(record.taskId);
        } else if (state === "failed") {
          this.outbound.update(
            record.taskId,
            { state: "failed", error: typeof status.error === "string" ? status.error : "remote failure" },
            this.now(),
          );
          this.recordOutcome(record.taskId, false);
        } else if (state === "running" && record.state !== "running") {
          this.outbound.update(record.taskId, { state: "running" }, this.now());
        }
      } catch {
        // 链路没问题但方法不认识 / 对端重启丢了状态：留给 deadline 判 lost。
      }
    }
    return { lost, done };
  }

  /** 台账变了就通知面板：这是「点完派出立刻有反应」的唯一来源。 */
  private changed(): void {
    try {
      this.options.onTasksChanged?.();
    } catch {
      // 通知失败不能影响台账本身：面板退回轮询，任务照旧推进。
    }
  }

  /** 只允许把任务往前推：终态不可回退，也不会被迟到的 accepted/failed 覆盖。 */
  private advance(taskId: string, patch: Partial<TaskRecord> & { state?: TaskRecord["state"] }): void {
    const current = this.outbound.get(taskId);
    if (!current || isTerminalState(current.state)) return;
    this.outbound.update(taskId, patch, this.now());
    this.changed();
  }

  /**
   * 本机用户主动掐掉一个入站任务（面板上的「中断」）。
   * 与对端发 task.cancel 走同一套收尾：先 abort，再把台账推到 cancelled。
   */
  cancelInbound(taskId: string): { cancelled: boolean } {
    const controller = this.inflight.get(taskId);
    if (controller) {
      controller.abort();
      this.inflight.delete(taskId);
    }
    const record = this.inbound.get(taskId);
    if (record && !isTerminalState(record.state)) {
      this.inbound.update(taskId, { state: "cancelled" }, this.now());
      this.changed();
    }
    return { cancelled: Boolean(controller) };
  }

  private async pullResult(
    link: FabricLink,
    record: TaskRecord,
    status: Record<string, unknown>,
  ): Promise<ArtifactRef | null> {
    const ref = status.resultRef;
    if (!ref || typeof ref !== "object") return null;
    const candidate = ref as ArtifactRef;
    if (typeof candidate.sha256 !== "string") return null;
    if (this.artifacts.has(candidate.sha256)) return candidate;
    try {
      const pulled = (await link.call("artifact.get", {
        sha256: candidate.sha256,
        len: candidate.len,
        kind: candidate.kind,
      })) as Record<string, unknown>;
      if (typeof pulled.data !== "string") return candidate;
      const stored = this.artifacts.put(Buffer.from(pulled.data, "base64"), candidate.kind ?? "result");
      return stored.sha256 === candidate.sha256 ? stored : candidate;
    } catch {
      // 拉不到就保留引用：下次对账或人工按需再取，不把已完成的任务判死。
      void record;
      return candidate;
    }
  }

  /** A 侧收到的事件：对端说它干完了 / 干挂了，直接落台账。 */
  async applyEvent(frame: Record<string, unknown>): Promise<void> {
    const taskId = typeof frame.taskId === "string" ? frame.taskId : "";
    const record = this.outbound.get(taskId);
    if (!record) return;
    if (frame.type === "task_done") {
      this.outbound.update(
        taskId,
        {
          state: "done",
          diffRef: isArtifactRef(frame.diffRef) ? (frame.diffRef as ArtifactRef) : null,
          summary: typeof frame.summary === "string" ? frame.summary : "",
          exitCode: typeof frame.exitCode === "number" ? frame.exitCode : null,
          files: Array.isArray(frame.files)
            ? frame.files.filter((item): item is string => typeof item === "string")
            : [],
        },
        this.now(),
      );
      // 对端回传的黑板声明：本机重新分配 seq（跨机 seq 不可比），作者标 remote。
      const boardSession = this.boardSessionByTask.get(taskId);
      if (boardSession) {
        this.boardSessionByTask.delete(taskId);
        const entries = sanitizeBoardHandoff(frame.boardEntries);
        if (entries.length > 0) {
          try {
            this.options.mergeBoard?.(boardSession, entries);
          } catch {
            // 并板失败不能影响任务终态：报告与 diff 才是交付物。
          }
        }
      }
      this.recordOutcome(taskId, true);
      this.changed();
      return;
    }
    if (frame.type === "task_progress") {
      this.advance(taskId, {
        progress: typeof frame.text === "string" ? frame.text.slice(0, 200) : "",
        progressCode: typeof frame.code === "string" ? frame.code.slice(0, 40) : "",
        progressParams:
          frame.params && typeof frame.params === "object"
            ? (frame.params as Record<string, string | number>)
            : null,
        progressAt: this.now(),
      });
      return;
    }
    if (frame.type === "task_failed") {
      this.outbound.update(
        taskId,
        { state: "failed", error: typeof frame.error === "string" ? frame.error : "remote failure" },
        this.now(),
      );
      this.recordOutcome(taskId, false);
      this.changed();
    }
  }

  /**
   * B 侧入口：所有入站方法都在这里。
   * 未配对的调用根本到不了这一层（握手阶段已拒绝），这里只做档位与参数校验。
   */
  async handleInbound(
    method: string,
    params: Record<string, unknown>,
    caller: { nodeId: string; grants: FabricGrant } = { nodeId: "", grants: "read-only" },
  ): Promise<unknown> {
    switch (method) {
      case "peer.status":
        return {
          online: true,
          queueDepth: this.inflight.size,
          hbAgeMs: 0,
          labels: this.labels?.() ?? [],
          // 真实负载：选机打分用。报不出来就是 null，调用方会按中性值处理。
          cpuLoad: cpuLoad(),
          memAvailableMb: memAvailableMb(),
          features: this.options.identity.nodeId ? ["fabric.task.v1"] : [],
        };
      case "artifact.put": {
        const data = typeof params.data === "string" ? Buffer.from(params.data, "base64") : null;
        if (!data) throw new FabricDispatchError("E_INVALID_PARAMS", "artifact data is required");
        const stored = this.artifacts.put(data, (params.kind as ArtifactRef["kind"]) ?? "input");
        if (typeof params.sha256 === "string" && params.sha256 !== stored.sha256) {
          throw new FabricDispatchError("E_ARTIFACT_CORRUPT", "pushed artifact does not match its sha256");
        }
        return { stored: true, sha256: stored.sha256, len: stored.len };
      }
      case "artifact.get": {
        const sha256 = typeof params.sha256 === "string" ? params.sha256 : "";
        if (!/^[0-9a-f]{64}$/.test(sha256)) {
          throw new FabricDispatchError("E_INVALID_PARAMS", "bad sha256");
        }
        const data = this.artifacts.read({
          sha256,
          len: typeof params.len === "number" ? params.len : 0,
          kind: (params.kind as ArtifactRef["kind"]) ?? "result",
        });
        return { sha256, len: data.length, data: data.toString("base64") };
      }
      case "task.submit":
        return this.acceptTask(params, caller);
      case "task.followup":
        return this.acceptFollowup(params, caller);
      case "task.close": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!/^[0-9a-f]{16}$/.test(sessionId)) {
          throw new FabricDispatchError("E_INVALID_PARAMS", "bad sessionId");
        }
        const released = Boolean(await this.options.runner?.release?.(sessionId));
        return { closed: released };
      }
      case "task.status": {
        const taskId = typeof params.taskId === "string" ? params.taskId : "";
        const record = this.inbound.get(taskId);
        if (!record) return { state: "unknown" };
        return {
          state: record.state,
          summary: record.summary,
          files: record.files,
          exitCode: record.exitCode,
          error: record.error,
          resultRef: record.resultRef,
          diffRef: record.diffRef,
          sessionId: record.sessionId,
          sessionAlive: record.sessionId
            ? Boolean(this.options.runner?.hasSession?.(record.sessionId))
            : false,
        };
      }
      case "task.cancel": {
        const taskId = typeof params.taskId === "string" ? params.taskId : "";
        const controller = this.inflight.get(taskId);
        if (controller) {
          controller.abort();
          this.inflight.delete(taskId);
        }
        const record = this.inbound.get(taskId);
        if (record && record.state !== "done") {
          this.inbound.update(taskId, { state: "cancelled" }, this.now());
          this.changed();
        }
        return { cancelled: Boolean(controller) };
      }
      default:
        throw new FabricDispatchError("E_PROTOCOL", `unknown fabric method: ${method}`);
    }
  }

  /** B 侧上报的能力标签（例如 gpu / build / long-running）。 */
  labels: (() => string[]) | null = null;

  private async acceptTask(
    params: Record<string, unknown>,
    caller: { nodeId: string; grants: FabricGrant },
  ): Promise<unknown> {
    const taskId = typeof params.taskId === "string" ? params.taskId : "";
    if (!/^[0-9a-f]{16}$/.test(taskId)) {
      throw new FabricDispatchError("E_INVALID_PARAMS", "bad taskId");
    }
    const prompt = typeof params.prompt === "string" ? params.prompt : "";
    if (!prompt.trim()) throw new FabricDispatchError("E_INVALID_PARAMS", "prompt is required");
    const deadlineClass = params.deadlineClass;
    if (
      typeof deadlineClass !== "string" ||
      !(deadlineClass in FABRIC_DEADLINE_MS)
    ) {
      throw new FabricDispatchError("E_INVALID_PARAMS", "unknown deadlineClass");
    }
    const existing = this.inbound.get(taskId);
    // 幂等：同一个 taskId 再来一次（对端重连重发）绝不能跑第二遍。
    if (existing && existing.state !== "lost" && existing.state !== "failed") {
      return { accepted: true, state: existing.state, idempotent: true };
    }
    const grant = caller.grants;
    const tools = FABRIC_TOOLS_BY_GRANT[grant];
    const inputRef = params.inputRef && typeof params.inputRef === "object" ? (params.inputRef as ArtifactRef) : null;
    // 对端带来的黑板快照：只做展示（拼进 prompt），绝不当成本机的状态。
    const boardSnapshot = sanitizeBoardHandoff(params.boardSnapshot);
    // 续跑：发起方给了 sessionId 且自己声明能续，才保留工作区。
    const sessionId =
      params.continuable === true && typeof params.sessionId === "string" && /^[0-9a-f]{16}$/.test(params.sessionId)
        ? params.sessionId
        : "";
    const record = this.inbound.create({
      taskId,
      peerId: caller.nodeId,
      deadlineClass: deadlineClass as FabricDeadlineClass,
      workspaceHint: typeof params.workspaceHint === "string" ? params.workspaceHint : "",
      prompt,
      inputRef,
      ...(sessionId ? { sessionId } : {}),
      now: this.now(),
    });
    this.changed();
    const runner = this.options.runner;
    if (!runner) {
      this.inbound.update(taskId, { state: "failed", error: "E_UNSUPPORTED: no remote runner" }, this.now());
      throw new FabricDispatchError("E_UNSUPPORTED", "E_UNSUPPORTED: this host has no remote runner");
    }
    this.startInboundRun({
      taskId,
      peerId: caller.nodeId,
      run: async (signal, onProgress, onWorkspace) => {
        const input = inputRef ? this.artifacts.read(inputRef) : null;
        return runner.run({
          taskId,
          // 快照只拼进这一轮的任务文本：面板与台账里留的是原始 prompt。
          prompt: boardSnapshot.length > 0 ? `${boardPromptPrefix(boardSnapshot)}${prompt}` : prompt,
          workspaceHint: record.workspaceHint,
          grant,
          tools,
          input,
          signal,
          onProgress,
          onWorkspace,
          ...(sessionId ? { continuable: true, sessionId } : {}),
        });
      },
    });
    return { accepted: true, state: "running", grant, tools };
  }

  /**
   * 入站任务（首轮 / 续跑）的唯一执行出口。
   *
   * 所有对外副作用（inflight 记账、进度节流、终态落账、推事件）只在这里写一次：
   * 首轮和续跑走不同的 runner 方法，但「跑完怎么记账」必须一模一样。
   */
  private startInboundRun(input: {
    taskId: string;
    peerId: string;
    run: (
      signal: AbortSignal,
      onProgress: (note: FabricProgressNote) => void,
      onWorkspace: (cwd: string) => void,
    ) => Promise<FabricRemoteResult>;
  }): void {
    const { taskId, peerId } = input;
    const controller = new AbortController();
    this.inflight.set(taskId, controller);
    this.inbound.update(taskId, { state: "running", pid: process.pid }, this.now());
    void (async () => {
      try {
        let lastProgressAt = 0;
        let lastProgressText = "";
        const onProgress = (note: FabricProgressNote) => {
          const value = note.text.trim().slice(0, 200);
          if (!value || value === lastProgressText) return;
          const now = this.now();
          // 节流 2 秒：进度是控制帧，不是日志流；两条之间太密只会挤占心跳。
          if (lastProgressAt !== 0 && now - lastProgressAt < FABRIC_PROGRESS_THROTTLE_MS) return;
          lastProgressAt = now;
          lastProgressText = value;
          this.inbound.update(
            taskId,
            {
              progress: value,
              progressCode: note.code,
              progressParams: note.params ?? null,
              progressAt: now,
            },
            now,
          );
          this.options.notify?.(peerId, {
            type: "task_progress",
            taskId,
            text: value,
            code: note.code,
            ...(note.params ? { params: note.params } : {}),
          });
        };
        const onWorkspace = (cwd: string) => {
          this.inbound.update(taskId, { workspaceCwd: cwd }, this.now());
          this.changed();
        };
        const result = await input.run(controller.signal, onProgress, onWorkspace);
        const resultRef = result.result ? this.artifacts.put(result.result, "result") : null;
        const diffRef = result.diff ? this.artifacts.put(result.diff, "diff") : null;
        this.inbound.update(
          taskId,
          {
            state: "done",
            summary: result.summary,
            files: result.files ?? [],
            exitCode: result.exitCode ?? 0,
            resultRef,
            diffRef,
          },
          this.now(),
        );
        this.options.notify?.(peerId, {
          type: "task_done",
          taskId,
          summary: result.summary,
          files: result.files ?? [],
          exitCode: result.exitCode ?? 0,
          resultRef,
          diffRef,
          // 远端 agent 在自己机器上写的声明：随交付一并回传，发起方并入它的黑板。
          ...(this.options.readBoard
            ? { boardEntries: remoteBoardTail(this.options.agentDir, taskId) }
            : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.inbound.update(
          taskId,
          {
            state: controller.signal.aborted ? "cancelled" : "failed",
            error: message,
          },
          this.now(),
        );
        this.options.notify?.(peerId, { type: "task_failed", taskId, error: message });
      } finally {
        this.inflight.delete(taskId);
      }
    })();
  }

  /**
   * 接续跑：在同一会话（工作区 + 消息快照）上再跑一轮。
   *
   * 会话不存在时必须明确回 E_NO_SESSION —— 让发起方改派新任务，
   * 而不是让它以为「补一句话就能接着干」而反复重试。
   */
  private async acceptFollowup(
    params: Record<string, unknown>,
    caller: { nodeId: string; grants: FabricGrant },
  ): Promise<unknown> {
    const taskId = typeof params.taskId === "string" ? params.taskId : "";
    if (!/^[0-9a-f]{16}$/.test(taskId)) {
      throw new FabricDispatchError("E_INVALID_PARAMS", "bad taskId");
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!/^[0-9a-f]{16}$/.test(sessionId)) {
      throw new FabricDispatchError("E_INVALID_PARAMS", "bad sessionId");
    }
    const prompt = typeof params.prompt === "string" ? params.prompt : "";
    if (!prompt.trim()) throw new FabricDispatchError("E_INVALID_PARAMS", "prompt is required");
    const deadlineClass = params.deadlineClass;
    if (typeof deadlineClass !== "string" || !(deadlineClass in FABRIC_DEADLINE_MS)) {
      throw new FabricDispatchError("E_INVALID_PARAMS", "unknown deadlineClass");
    }
    const existing = this.inbound.get(taskId);
    // 幂等：同一个 taskId 重发绝不能跑第二轮。
    if (existing && existing.state !== "lost" && existing.state !== "failed") {
      return { accepted: true, state: existing.state, idempotent: true };
    }
    const runner = this.options.runner;
    if (!runner?.continue) {
      throw new FabricDispatchError("E_UNSUPPORTED", "E_UNSUPPORTED: this host cannot continue sessions");
    }
    if (runner.hasSession && !runner.hasSession(sessionId)) {
      throw new FabricDispatchError(
        "E_NO_SESSION",
        "E_NO_SESSION: session expired or this host restarted; dispatch a new task instead",
      );
    }
    const parentTaskId =
      typeof params.parentTaskId === "string" && /^[0-9a-f]{16}$/.test(params.parentTaskId)
        ? params.parentTaskId
        : null;
    const attempt =
      typeof params.attempt === "number" && Number.isInteger(params.attempt) && params.attempt >= 1
        ? params.attempt
        : 1;
    this.inbound.create({
      taskId,
      peerId: caller.nodeId,
      deadlineClass: deadlineClass as FabricDeadlineClass,
      prompt,
      sessionId,
      parentTaskId,
      attempt,
      now: this.now(),
    });
    this.changed();
    const grant = caller.grants;
    const tools = FABRIC_TOOLS_BY_GRANT[grant];
    this.startInboundRun({
      taskId,
      peerId: caller.nodeId,
      run: (signal, onProgress, onWorkspace) =>
        runner.continue!({
          taskId,
          sessionId,
          prompt,
          grant,
          tools,
          input: null,
          signal,
          onProgress,
          onWorkspace,
        }),
    });
    return { accepted: true, state: "running", sessionId, attempt };
  }

  /**
   * 发起方续跑：找到原任务的会话，把新 prompt 发过去。
   *
   * 每次续跑都是**一条新的任务记录**（新 taskId，带 parentTaskId / attempt）：
   * 「台账终态不再变」这条不变量比「一条任务多轮」更重要 —— 每条记录都能独立对账、
   * 独立重试，出问题时能一眼看出是第几轮坏掉的。
   */
  async followup(input: FollowupInput): Promise<FollowupResult> {
    const prompt = (input.prompt ?? "").trim();
    if (!prompt) return { ok: false, code: "E_INVALID_PARAMS", reason: "prompt is required" };
    const records = this.outbound.list();
    const explicit = (input.sessionId ?? "").trim();
    const parent = explicit
      ? records.find((record) => record.sessionId === explicit) ?? null
      : input.taskId
        ? this.outbound.get(input.taskId)
        : null;
    const sessionId = explicit || parent?.sessionId || "";
    if (!parent || !sessionId) {
      return {
        ok: false,
        code: "E_NO_SESSION",
        reason: "没有可续跑的会话：原始任务必须用 continuable 派出",
      };
    }
    const peers = listPeers(this.options.agentDir);
    const peer = peers.find((item) => item.nodeId === parent.peerId);
    if (!peer) return { ok: false, code: "E_PEER_UNKNOWN", reason: "peer record disappeared" };
    if (!peer.features.includes("fabric.continue.v1")) {
      return { ok: false, code: "E_UNSUPPORTED", reason: "对端版本不支持续跑" };
    }
    const deadlineClass = input.deadlineClass ?? parent.deadlineClass;
    const attempt =
      records
        .filter((record) => record.sessionId === sessionId)
        .reduce((max, record) => Math.max(max, record.attempt), 0) + 1;
    const taskId = taskIdFor({
      prompt,
      deadlineClass,
      inputSha256: null,
      salt: sessionId + ":" + String(attempt),
    });
    const link = await this.linkFor(peer);
    if (!link) return { ok: false, code: "E_PEER_OFFLINE", reason: peer.name + " 连不上" };
    this.outbound.create({
      taskId,
      peerId: peer.nodeId,
      deadlineClass,
      prompt,
      sessionId,
      parentTaskId: parent.taskId,
      attempt,
      now: this.now(),
    });
    try {
      await link.call("task.followup", {
        taskId,
        sessionId,
        parentTaskId: parent.taskId,
        attempt,
        prompt,
        deadlineClass,
      });
      this.advance(taskId, { state: "accepted" });
      this.changed();
      return {
        ok: true,
        taskId,
        sessionId,
        peerId: peer.nodeId,
        attempt,
        reason: "第 " + String(attempt) + " 次续跑已送达",
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.advance(taskId, { state: "failed", error: message });
      return {
        ok: false,
        code: "E_DISPATCH_FAILED",
        reason: "续跑投递失败（会话可能已过期，改派新任务）：" + message,
      };
    }
  }

  /** 主动收尾：通知对端释放工作区，避免占着磁盘等 TTL。 */
  async closeSession(sessionId: string): Promise<{ ok: boolean; closed: boolean }> {
    const record = this.outbound.list().find((item) => item.sessionId === sessionId) ?? null;
    if (!record) return { ok: false, closed: false };
    const peer = listPeers(this.options.agentDir).find((item) => item.nodeId === record.peerId);
    const link = peer ? await this.linkFor(peer) : null;
    if (!link) return { ok: false, closed: false };
    try {
      const reply = (await link.call("task.close", { sessionId })) as { closed?: unknown };
      return { ok: true, closed: reply?.closed === true };
    } catch {
      return { ok: false, closed: false };
    }
  }

  /** 空闲会话回收：宿主定时调用；返回本机（B 侧）回收掉的会话 id。 */
  async sweepSessions(at = this.now()): Promise<string[]> {
    const runner = this.options.runner;
    if (!runner?.sweep) return [];
    // 用调用方给的时间：service.sweep(now) 测的是「从现在往后跳」，两套时钟会打架。
    const released = await runner.sweep(at);
    if (released.length > 0) this.changed();
    return released;
  }

  /**
   * 为每台已配对机器维持一条常驻连接：配对即连、断线自动重连、取消配对才断。
   * 这是「不手动取消就一直连着」的落点；返回本次新增/移除的 nodeId 便于记日志。
   */
  keepAlive(peers = listPeers(this.options.agentDir)): { started: string[]; stopped: string[] } {
    const wanted = new Set(peers.map((peer) => peer.nodeId));
    const stopped: string[] = [];
    for (const [nodeId, connection] of this.connections) {
      if (wanted.has(nodeId)) continue;
      connection.stop();
      this.connections.delete(nodeId);
      this.links.delete(nodeId);
      stopped.push(nodeId);
    }
    const started: string[] = [];
    for (const peer of peers) {
      if (this.connections.has(peer.nodeId)) continue;
      const connection = new FabricPeerConnection({
        identity: this.options.identity,
        peer: { nodeId: peer.nodeId, address: peer.address, port: peer.port },
        appVersion: this.options.appVersion,
        log: this.options.log,
      });
      // 对端推来的完成事件直接落台账：不用等下一次面板轮询。
      connection.onEvent((frame) => {
        void this.applyEvent(frame);
      });
      connection.start();
      this.connections.set(peer.nodeId, connection);
      started.push(peer.nodeId);
    }
    return { started, stopped };
  }

  /**
   * 强制重建某台机器的连接。
   *
   * 配对状态变化时必须重建：配对前建立的连接是「受限会话」（只放行 pair.request），
   * 它会一直连着，不重建就永远派不出活——这个 bug 只有真的跑一遍才看得出来。
   */
  resetConnection(nodeId: string): void {
    const connection = this.connections.get(nodeId);
    if (connection) {
      connection.stop();
      this.connections.delete(nodeId);
      this.links.delete(nodeId);
    }
    this.keepAlive();
  }

  /** 每台机器的连接状态，给面板与排障用。 */
  connectionStates(): Record<string, FabricConnState> {
    const states: Record<string, FabricConnState> = {};
    for (const [nodeId, connection] of this.connections) states[nodeId] = connection.state;
    return states;
  }

  /** 关掉所有链路（Host 退出时）。 */
  close(): void {
    for (const connection of this.connections.values()) connection.stop();
    this.connections.clear();
    for (const link of this.links.values()) link.close();
    this.links.clear();
    for (const controller of this.inflight.values()) controller.abort();
    this.inflight.clear();
    void this.options.runner?.releaseAll?.();
  }

  /** 供 UI 展示：已配对机器 + 当前推断的负载。 */
  snapshot(): {
    peers: FabricPeer[];
    loads: PeerLoad[];
    tasks: TaskRecord[];
    /** 入站台账：本机正在替别人跑的任务，面板单独一段展示。 */
    inboundTasks: TaskRecord[];
  } {
    const peers = listPeers(this.options.agentDir);
    const loads = [...this.loads.values()];
    // 常驻连接已经 online、但这一轮 peer.status 还没落地时先按链路状态给个在线：
    // 否则刚从「配对成功」走到「第一次探测」之间，面板会显示几秒离线。
    const seen = new Set(loads.map((load) => load.nodeId));
    for (const peer of peers) {
      if (seen.has(peer.nodeId)) continue;
      if (this.connections.get(peer.nodeId)?.state !== "online") continue;
      loads.push({
        nodeId: peer.nodeId,
        online: true,
        queueDepth: 0,
        hbAgeMs: 0,
        labels: [],
        at: this.now(),
      });
    }
    return {
      peers,
      loads,
      tasks: this.outbound.list(),
      // 入站任务单独给出去：面板要能回答「现在谁在动我的机器」。
      inboundTasks: this.inbound.list(),
    };
  }
}

/** 进度推送节流窗口：2 秒一条够看了，再密就是把控制帧当日志刷。 */
export const FABRIC_PROGRESS_THROTTLE_MS = 2_000;

export class FabricDispatchError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FabricDispatchError";
    this.code = code;
  }
}

export function grantToolList(grant: FabricGrant): readonly string[] {
  return FABRIC_TOOLS_BY_GRANT[grant];
}

export function grantCovers(grant: FabricGrant, tool: string): boolean {
  return grantAllows(grant, tool);
}

export function peerStorePathFor(agentDir: string): string {
  return peersStorePath(agentDir);
}

export type { FabricFeature };
