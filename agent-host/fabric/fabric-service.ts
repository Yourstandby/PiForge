/**
 * Fabric 的组装根：身份 + peer 表 + 监听 + 发现 + 调度 + 清理。
 *
 * server.ts 只需要 「start() / stop() / snapshot() / dispatch() / pair()」五个入口，
 * 不必知道内部有几种模块——这样接线只有一处，回归面积最小。
 */
import {
  FABRIC_FEATURES,
  type FabricGrant,
  type FabricPeer,
} from "../../contract/domains/fabric.ts";
import {
  ArtifactStore,
  ARTIFACT_REFERENCED_TTL_MS,
} from "./artifacts.ts";
import { FabricDispatcher, sanitizeLabels, type FabricRemoteRunner, type SubmitInput } from "./dispatcher.ts";
import { TaskLedger, isTerminalState } from "./dispatch.ts";
import { discoverPeer, startResponder, type DiscoveryResponder } from "./discovery.ts";
import { startFabricListener, type FabricListener } from "./fabric-server.ts";
import {
  PairingGuard,
  PairingSession,
  loadOrCreateIdentity,
  type FabricIdentity,
} from "./pairing.ts";
import { deletePeer, getPeer, listPeers, savePeer } from "./peer-store.ts";

/** 终态任务记录留一天：够事后追查，又不至于把 tasks 目录堆成垃圾场。 */
export const FABRIC_TASK_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface FabricServiceOptions {
  agentDir: string;
  appVersion?: string;
  runner?: FabricRemoteRunner;
  /** 本机对外宣告的能力标签（例如 gpu / build）。 */
  labels?: () => string[];
  host?: string;
  port?: number;
  /** 共享上下文名：发现包里带它，防止同网不同团队互相认领。 */
  ctx?: string;
  log?: (message: string) => void;
  now?: () => number;
}

export interface PairInput {
  nodeId: string;
  publicKey: string;
  name: string;
  address: string;
  port: number;
  grants: FabricGrant;
  /** 用户在弹窗上比对的 6 位码；不给就视为「只点确认、不比码」。 */
  sas?: string;
}

export type PairResult =
  | { ok: true; peer: FabricPeer; sas: string }
  | { ok: false; code: string; reason: string };

export class FabricService {
  readonly identity: FabricIdentity;
  readonly dispatcher: FabricDispatcher;
  readonly artifacts: ArtifactStore;
  readonly outbound: TaskLedger;
  readonly inbound: TaskLedger;
  private readonly options: FabricServiceOptions;
  private readonly guard = new PairingGuard();
  private listener: FabricListener | null = null;
  private responder: DiscoveryResponder | null = null;
  private pendingPair: PairingSession | null = null;
  private started = false;

  constructor(options: FabricServiceOptions) {
    this.options = options;
    this.identity = loadOrCreateIdentity(options.agentDir, this.now());
    this.artifacts = new ArtifactStore(options.agentDir);
    this.outbound = new TaskLedger(options.agentDir, "outbound");
    this.inbound = new TaskLedger(options.agentDir, "inbound");
    this.dispatcher = new FabricDispatcher({
      agentDir: options.agentDir,
      identity: this.identity,
      runner: options.runner,
      artifacts: this.artifacts,
      outbound: this.outbound,
      inbound: this.inbound,
      appVersion: options.appVersion,
      log: options.log,
      now: options.now,
    });
    if (options.labels) this.dispatcher.labels = options.labels;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get nodeId(): string {
    return this.identity.nodeId;
  }

  get port(): number {
    return this.listener?.port ?? 0;
  }

  /**
   * 启动：监听 + 应答发现。任何一个失败都不阻断另一个（跨网用不到广播，
   * 端口占用也不该死掉整个 Host）——只记日志。
   */
  async start(): Promise<{ port: number; discPort: number | null }> {
    if (this.started) return { port: this.port, discPort: this.responder?.port ?? null };
    this.started = true;
    const listen = (port?: number) =>
      startFabricListener({
        identity: this.identity,
        host: this.options.host ?? "0.0.0.0",
        port,
        appVersion: this.options.appVersion,
        log: this.options.log,
        isPaired: (nodeId) => Boolean(getPeer(this.options.agentDir, nodeId)),
        onCall: (method, params, caller) => {
          // 档位来自配对记录，不来自对端自报：自报的一律不可信。
          const peer = getPeer(this.options.agentDir, caller.nodeId);
          if (!peer) throw new Error("E_PEER_UNKNOWN");
          return this.dispatcher.handleInbound(method, params, {
            nodeId: caller.nodeId,
            grants: peer.grants,
          });
        },
      });
    try {
      this.listener = await listen(this.options.port);
    } catch (error) {
      // 端口被占（同机多实例 / 别的程序）不该让整台机器的 Fabric 起不来：
      // 退到系统分配的临时端口——跨网场景本来就由人填地址。
      this.options.log?.(
        `fabric listen on ${this.options.port ?? "default"} failed, falling back to ephemeral: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.listener = await listen(0);
    }
    try {
      this.responder = await startResponder({
        nodeName: this.displayName(),
        tcpPort: this.listener.port,
        ctx: this.options.ctx ?? "piforge",
        log: this.options.log,
      });
    } catch (error) {
      this.options.log?.(
        `fabric discovery disabled: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // 已配对机器各开一条常驻连接：配对即连，不手动取消就一直连着。
    const keep = this.dispatcher.keepAlive();
    if (keep.started.length > 0) {
      this.options.log?.(`fabric keep-alive started for ${keep.started.length} peer(s)`);
    }
    return { port: this.listener.port, discPort: this.responder?.port ?? null };
  }

  async stop(): Promise<void> {
    this.started = false;
    this.dispatcher.close();
    await this.responder?.close();
    this.responder = null;
    await this.listener?.close();
    this.listener = null;
  }

  /** 本机在发现包里的名字：主机名 + nodeId 前缀，两台机器重名也能区分。 */
  displayName(): string {
    return `${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "piforge"}-${this.identity.nodeId.slice(0, 6)}`;
  }

  /**
   * 配对：算 SAS + ECDH，并（可选）核对用户看到的 6 位码；确认后才写 peer 记录。
   * 失败不写任何持久化状态——「点了拒绝」等价于什么都没发生。
   */
  pair(input: PairInput): PairResult {
    const locked = this.guard.lockedUntil(input.nodeId);
    if (locked > this.now()) {
      return { ok: false, code: "E_PAIR_LOCKED", reason: `配对被锁定直到 ${new Date(locked).toISOString()}` };
    }
    let session: PairingSession;
    try {
      session = new PairingSession(this.identity, input.nodeId, input.publicKey, this.now(), {
        windowMs: 60_000,
      });
    } catch (error) {
      return { ok: false, code: "E_INVALID_PARAMS", reason: error instanceof Error ? error.message : "bad key" };
    }
    this.pendingPair = session;
    const confirmed = session.confirm({ sas: input.sas }, this.now());
    if (confirmed.ok === false) {
      if (confirmed.code === "E_PAIR_LOCKED") this.guard.recordFailure(input.nodeId, this.now());
      else if (confirmed.code === "E_PAIR_SAS_MISMATCH") this.guard.recordFailure(input.nodeId, this.now());
      this.pendingPair = null;
      return { ok: false, code: confirmed.code, reason: "配对未通过" };
    }
    this.guard.reset(input.nodeId);
    const peer = savePeer(this.options.agentDir, {
      nodeId: input.nodeId,
      name: input.name,
      address: input.address,
      port: input.port,
      grants: input.grants,
      features: [...FABRIC_FEATURES],
      appVersion: this.options.appVersion ?? "",
      lastSeenAt: this.now(),
    });
    this.pendingPair = null;
    // 刚配上的机器立刻建立常驻连接，不必等第一次派活。
    this.dispatcher.keepAlive();
    return { ok: true, peer, sas: session.sas };
  }

  /** 当前待确认的配对：UI 拿 sas 显示给用户比对。 */
  pendingSas(): string | null {
    return this.pendingPair?.sas ?? null;
  }

  unpair(nodeId: string): boolean {
    const removed = deletePeer(this.options.agentDir, nodeId);
    // 取消配对立刻断开常驻连接（这是唯一会主动断开的路径）。
    if (removed) this.dispatcher.keepAlive();
    return removed;
  }

  /** 一键检索匹配：局域网广播找对端，返回 host:port。 */
  async discover(wantNode: string, timeoutMs?: number): Promise<string | null> {
    return discoverPeer({
      wantNode,
      ctx: this.options.ctx ?? "piforge",
      timeoutMs,
      log: this.options.log,
    });
  }

  snapshot(): {
    nodeId: string;
    /** 本机公钥：配对时对方要抄的就是它（公钥本来就不是秘密）。 */
    publicKey: string;
    displayName: string;
    port: number;
    peers: FabricPeer[];
    loads: ReturnType<FabricDispatcher["snapshot"]>["loads"];
    tasks: ReturnType<FabricDispatcher["snapshot"]>["tasks"];
  } {
    const snap = this.dispatcher.snapshot();
    return {
      nodeId: this.identity.nodeId,
      publicKey: this.identity.publicKey,
      displayName: this.displayName(),
      port: this.port,
      ...snap,
    };
  }

  async dispatch(input: SubmitInput): Promise<Awaited<ReturnType<FabricDispatcher["submit"]>>> {
    return this.dispatcher.submit(input);
  }

  /** 断线对账：重连后第一件事，先问对端干完没有，再谈重派。 */
  async reconcile(): Promise<{ lost: string[]; done: string[] }> {
    return this.dispatcher.reconcile();
  }

  /** 磁盘清理：无主产物 24h、有主 7 天、终态任务记录 24h。 */
  sweep(now = this.now()): { artifacts: number; tasks: number } {
    const referenced = new Set<string>();
    for (const ledger of [this.outbound, this.inbound]) {
      for (const sha of ledger.references()) referenced.add(sha);
    }
    const artifacts = this.artifacts.sweep(referenced, now).removed;
    const tasks =
      this.outbound.prune(FABRIC_TASK_RETENTION_MS, now) +
      this.inbound.prune(FABRIC_TASK_RETENTION_MS, now);
    void ARTIFACT_REFERENCED_TTL_MS;
    return { artifacts, tasks };
  }

  /** 供 UI 的「已配对机器」列表：负载是上一轮探测的快照，未探测则为空。 */
  /** 每台机器的连接状态（online / reconnecting / manual-off），面板直接显示。 */
  connectionStates(): Record<string, string> {
    return this.dispatcher.connectionStates();
  }

  peerRows(): { peer: FabricPeer; online: boolean; queueDepth: number | null; labels: string[] }[] {
    const loads = new Map(this.dispatcher.snapshot().loads.map((load) => [load.nodeId, load]));
    return listPeers(this.options.agentDir).map((peer) => {
      const load = loads.get(peer.nodeId);
      return {
        peer,
        online: load?.online ?? false,
        queueDepth: load?.queueDepth ?? null,
        labels: sanitizeLabels(load?.labels ?? []),
      };
    });
  }

  isTerminal(taskId: string): boolean {
    const record = this.outbound.get(taskId);
    return record ? isTerminalState(record.state) : false;
  }
}

