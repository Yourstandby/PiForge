/**
 * Fabric 的组装根：身份 + peer 表 + 监听 + 发现 + 调度 + 清理。
 *
 * server.ts 只需要 「start() / stop() / snapshot() / dispatch() / pair()」五个入口，
 * 不必知道内部有几种模块——这样接线只有一处，回归面积最小。
 */
import {
  FABRIC_DEFAULT_PORT,
  FABRIC_FEATURES,
  type FabricGrant,
  type FabricPeer,
} from "../../contract/domains/fabric.ts";
import {
  ArtifactStore,
  ARTIFACT_REFERENCED_TTL_MS,
} from "./artifacts.ts";
import {
  FabricDispatcher,
  sanitizeLabels,
  type FabricRemoteRunner,
  type FollowupInput,
  type FollowupResult,
  type SubmitInput,
} from "./dispatcher.ts";
import { TaskLedger, isTerminalState } from "./dispatch.ts";
import {
  discoverPeer,
  scanLan,
  startAnnouncer,
  startResponder,
  sanitizeDiscoveryTargets,
  type Announcer,
  type DiscoveryResponder,
  type NearbyDevice,
} from "./discovery.ts";
import { dialFabricLink, requestPairing as requestPairingTransport } from "./transport.ts";
import { applyPatchToRepo, type ApplyPatchResult } from "./fabric-apply.ts";
import { startFabricListener, type FabricListener } from "./fabric-server.ts";
import {
  PAIRING_WINDOW_MS,
  PairingGuard,
  PairingSession,
  loadOrCreateIdentity,
  nodeIdOf,
  type FabricIdentity,
} from "./pairing.ts";
import { deletePeer, getPeer, listPeers, savePeer } from "./peer-store.ts";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 终态任务记录留一天：够事后追查，又不至于把 tasks 目录堆成垃圾场。 */
export const FABRIC_TASK_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * 回收周期：续跑会话的 TTL 是 15 分钟，5 分钟扫一次，最坏 20 分钟后释放工作区。
 *
 * 为什么必须有定时器：sweep 以前只由面板/UI 触发 —— 没人开面板就永远不回收，
 * 续跑会话会在对端磁盘上无限期堆 worktree。TTL 没有驱动它的时钟就等于没有 TTL。
 */
export const FABRIC_SWEEP_INTERVAL_MS = 5 * 60_000;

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
  /** 有配对请求进来时通知本机 UI：面板从「4 秒轮询」变成「有人敲门立刻弹出来」。 */
  onPairRequestNotice?: (request: InboundPairRequest) => void;
  /** 任务台账一有变化就通知本机 UI（出站 + 入站共用这一条通道）。 */
  onTasksChanged?: () => void;
}

/** 未配对对端发来的配对请求（等本机用户点允许）。 */
export interface InboundPairRequest {
  nodeId: string;
  publicKey: string;
  name: string;
  address: string;
  port: number;
  /** 两端显示同一个 6 位对照码，用户核对一致再点允许。 */
  sas: string;
  at: number;
}

/** 本机发起、等对方点允许的配对请求。 */
export interface OutboundPairRequest {
  nodeId: string;
  publicKey: string;
  name: string;
  address: string;
  port: number;
  sas: string;
  at: number;
}

/** diff 预览上限：再大也只给这么多，够看改动、不够撑爆 WebView。 */
export const FABRIC_DIFF_PREVIEW_BYTES = 256 * 1024;

/** 配对请求的保鲜期：过期就丢，避免面板里躺着一周前的请求。 */
export const FABRIC_PAIR_REQUEST_TTL_MS = 10 * 60 * 1000;

/** 在线探测间隔：面板 2 秒轮询一次，这里同频就够，再密就是拿控制帧刷对端日志。 */
export const FABRIC_LOAD_REFRESH_MS = 2_000;

/**
 * 扫描结果缓存：面板 2 秒扫一次，而「点某台配对」必须用同一份结果里的地址。
 * 缓存也顺带挡住「前端自己编一个地址让宿主去连」——地址只能来自本机广播。
 */
export const FABRIC_SCAN_CACHE_MS = 5_000;

/** 跨网发现目标落盘在 agentDir：填一次，重启后继续单播点名。 */
const DISCOVERY_TARGETS_FILE = "discovery-targets.json";

function discoveryTargetsPath(agentDir: string): string {
  return join(agentDir, "fabric", DISCOVERY_TARGETS_FILE);
}

function loadDiscoveryTargets(agentDir: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(discoveryTargetsPath(agentDir), "utf8")) as { targets?: unknown };
    return sanitizeDiscoveryTargets(parsed.targets);
  } catch {
    return [];
  }
}

function saveDiscoveryTargets(agentDir: string, targets: string[]): void {
  const path = discoveryTargetsPath(agentDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify({ schema: 1, targets }), "utf8");
    try {
      chmodSync(temp, 0o600);
    } catch {
      // 某些文件系统不给改权限位：内容才是重点。
    }
    renameSync(temp, path);
  } catch {
    // 存不下不该让面板炸掉：本次会话仍按内存里的清单扫描。
  }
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

import { mergeIntoLocalBoard, readLocalBoardTail } from "./board-bridge.ts";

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
  /** 入站配对请求：等本机用户点「允许」。 */
  private readonly inboundRequests = new Map<string, InboundPairRequest>();
  /** 出站配对请求：等对端用户点「允许」，之后本机自动补上 peer 记录。 */
  private readonly outboundRequests = new Map<string, OutboundPairRequest>();
  /** 被明确拒绝过的对端（带时间）：发起方下一次探测就能立刻知道，不用等 TTL。 */
  private readonly deniedRequests = new Map<string, number>();
  private started = false;
  private announcer: Announcer | null = null;
  /** 默认开：自家两台机器要能被零输入发现；公司/公共网可以在面板里关掉。 */
  private discoverable = true;
  private lastScan: { at: number; devices: NearbyDevice[] } | null = null;
  /** 跨网发现目标：广播被路由器挡住时，靠这份清单单播点名。 */
  private discoveryTargets: string[] = [];

  constructor(options: FabricServiceOptions) {
    this.options = options;
    this.identity = loadOrCreateIdentity(options.agentDir, this.now());
    this.discoveryTargets = loadDiscoveryTargets(options.agentDir);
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
      // 任务结束时主动推给发起方；没连上就返回 false（对方下次对账再收尾）。
      notify: (nodeId, frame) => this.listener?.publish(nodeId, frame) ?? false,
      /**
       * 黑板交接：派活时带走本机会话黑板的尾部，交付时把对端声明并回来。
       * 两边走同一份 CollabBoard —— 面板里看到的就是并入后的结果。
       */
      readBoard: (sessionId) => readLocalBoardTail(options.agentDir, sessionId),
      mergeBoard: (sessionId, entries) => mergeIntoLocalBoard(options.agentDir, sessionId, entries),
      // 台账变化 → 面板立刻重拉。宿主侧再节流成一条事件广播。
      ...(options.onTasksChanged ? { onTasksChanged: options.onTasksChanged } : {}),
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

  /** 在线探测的定时器，以及防重入闸（上一轮没跑完就跳过，不排队）。 */
  private refresher: NodeJS.Timeout | null = null;
  /** 回收定时器：续跑会话的 TTL 靠它落地，不能只指望用户打开面板。 */
  private sweeper: NodeJS.Timeout | null = null;
  private refreshing = false;

  /**
   * 已配对 nodeId 的内存集合。
   *
   * 入站链路的「是否已配对」要按每次调用现判（见 acceptFabricLink），而每次调用都去
   * 读一遍 peers.json 太贵，就在内存里留一份，配对 / 取消配对时同步更新。
   */
  private pairedIds: Set<string> | null = null;

  private isPairedNode(nodeId: string): boolean {
    if (!this.pairedIds) {
      this.pairedIds = new Set(listPeers(this.options.agentDir).map((peer) => peer.nodeId));
    }
    return this.pairedIds.has(nodeId);
  }

  private markPaired(nodeId: string): void {
    this.pairedIds ??= new Set();
    this.pairedIds.add(nodeId);
  }

  private markUnpaired(nodeId: string): void {
    this.pairedIds ??= new Set();
    this.pairedIds.delete(nodeId);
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
        isPaired: (nodeId) => this.isPairedNode(nodeId),
        onPairRequest: (info) => this.acceptPairRequest(info),
        onRestrictedCall: async (method, _params, caller) => {
          if (method !== "peer.status") {
            throw new Error("E_UNAUTHORIZED");
          }
          // 受限会话上的 peer.status：只回答「敲门状态」，不暴露任何负载信息。
          return {
            restricted: true,
            pending: this.inboundRequests.has(caller.nodeId),
            denied: this.deniedRequests.has(caller.nodeId),
            online: false,
            queueDepth: 0,
            hbAgeMs: null,
            labels: [],
          };
        },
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
    try {
      this.announcer = await startAnnouncer({
        nodeId: this.identity.nodeId,
        tcpPort: this.listener.port,
        ...(this.options.appVersion ? { appVersion: this.options.appVersion } : {}),
        enabled: () => this.discoverable,
        log: this.options.log,
      });
    } catch (error) {
      // 7799 被占用不该让 Fabric 起不来：退化成「只能手动填地址」，日志写清楚。
      this.options.log?.(
        `fabric announce disabled: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // 已配对机器各开一条常驻连接：配对即连，不手动取消就一直连着。
    const keep = this.dispatcher.keepAlive();
    if (keep.started.length > 0) {
      this.options.log?.(`fabric keep-alive started for ${keep.started.length} peer(s)`);
    }
    // 在线探测循环：少了它，「在线」只在派活时才算一次，刚配对成功的机器
    // 会在面板上一直显示离线（「上次在线：4 小时前」），看起来就像配对失败。
    this.refresher = setInterval(() => void this.refreshLoads(), FABRIC_LOAD_REFRESH_MS);
    this.refresher.unref?.();
    // 定时回收：过期续跑会话（worktree + 消息快照）与旧产物，不依赖 UI 触发。
    this.sweeper = setInterval(() => void this.sweep().catch(() => undefined), FABRIC_SWEEP_INTERVAL_MS);
    this.sweeper.unref?.();
    void this.refreshLoads();
    return { port: this.listener.port, discPort: this.responder?.port ?? null };
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.refresher) {
      clearInterval(this.refresher);
      this.refresher = null;
    }
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    // dispatcher.close() 里会把续跑会话全部释放（releaseAll），不留半截 worktree。
    this.dispatcher.close();
    await this.announcer?.close();
    this.announcer = null;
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
        windowMs: PAIRING_WINDOW_MS,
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
    this.markPaired(peer.nodeId);
    this.pendingPair = null;
    // 配对前可能已有一条受限连接（只放行 pair.request），必须重建才派得出活。
    this.dispatcher.resetConnection(peer.nodeId);
    return { ok: true, peer, sas: session.sas };
  }

  /** 当前待确认的配对：UI 拿 sas 显示给用户比对。 */
  pendingSas(): string | null {
    return this.pendingPair?.sas ?? null;
  }

  /**
   * 未配对对端敲门的处理：算出 SAS、排队等用户点允许，并回「收到了」。
   * 注意这里不写任何 peer 记录——只有用户的点击会写。
   */
  private async acceptPairRequest(info: {
    nodeId: string;
    publicKey: string;
    name: string;
    address: string;
    port: number;
    claimedPort: number;
  }): Promise<{ pending: boolean; sas: string; publicKey: string }> {
    this.prunePairRequests();
    const session = new PairingSession(this.identity, info.nodeId, info.publicKey, this.now(), {
      windowMs: FABRIC_PAIR_REQUEST_TTL_MS,
    });
    this.inboundRequests.set(info.nodeId, {
      nodeId: info.nodeId,
      publicKey: info.publicKey,
      name: info.name || info.nodeId.slice(0, 6),
      address: info.address,
      port: info.claimedPort || info.port,
      sas: session.sas,
      at: this.now(),
    });
    this.options.log?.(`fabric pair request from ${info.nodeId} at ${info.address} (sas=${session.sas})`);
    const stored = this.inboundRequests.get(info.nodeId);
    if (stored) this.options.onPairRequestNotice?.(stored);
    return { pending: true, sas: session.sas, publicKey: this.identity.publicKey };
  }

  /** 面板轮询用：两边待确认的请求，都带 6 位对照码。 */
  pendingRequests(): {
    inbound: InboundPairRequest[];
    outbound: OutboundPairRequest[];
    denied: string[];
  } {
    this.prunePairRequests();
    return {
      inbound: [...this.inboundRequests.values()],
      outbound: [...this.outboundRequests.values()],
      denied: [...this.deniedRequests.keys()],
    };
  }

  private prunePairRequests(now = this.now()): void {
    for (const [nodeId, request] of this.inboundRequests) {
      if (now - request.at > FABRIC_PAIR_REQUEST_TTL_MS) this.inboundRequests.delete(nodeId);
    }
    for (const [nodeId, request] of this.outboundRequests) {
      if (now - request.at > FABRIC_PAIR_REQUEST_TTL_MS) this.outboundRequests.delete(nodeId);
    }
    for (const [nodeId, at] of this.deniedRequests) {
      if (now - at > FABRIC_PAIR_REQUEST_TTL_MS) this.deniedRequests.delete(nodeId);
    }
  }

  /**
   * 本机发起配对（「让对方点一下确认」的一半）：
   * 连过去只调 pair.request，然后等对方在它自己的面板上点允许。
   */
  async requestPairing(input: {
    address: string;
    port: number;
    name?: string;
  }): Promise<{ ok: true; nodeId: string; sas: string } | { ok: false; code: string; reason: string }> {
    try {
      const reply = await requestPairingTransport({
        identity: this.identity,
        address: input.address,
        port: input.port,
        name: input.name ?? this.displayName(),
        listenPort: this.port,
        log: this.options.log,
      });
      const session = new PairingSession(this.identity, reply.nodeId, reply.publicKey, this.now(), {
        windowMs: FABRIC_PAIR_REQUEST_TTL_MS,
      });
      this.outboundRequests.set(reply.nodeId, {
        nodeId: reply.nodeId,
        publicKey: reply.publicKey,
        name: input.name ?? input.address,
        address: input.address,
        port: input.port,
        sas: session.sas,
        at: this.now(),
      });
      this.options.log?.(`fabric pair request sent to ${reply.nodeId} (sas=${session.sas})`);
      return { ok: true, nodeId: reply.nodeId, sas: session.sas };
    } catch (error) {
      return {
        ok: false,
        code: error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "E_PEER_OFFLINE",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 本机用户点「允许 / 拒绝」（另一半）。
   * 允许才会写 peer 记录——档位就是这一刻定的，之后不再悄悄提升。
   */
  confirmPairRequest(
    nodeId: string,
    accept: boolean,
    // 一键连默认只读：要给写权限必须重新配对一次，不能顺着「方便」悄悄升级。
    grants: FabricGrant = "read-only",
    name?: string,
  ): { ok: boolean; peer?: FabricPeer; code?: string } {
    const request = this.inboundRequests.get(nodeId);
    if (!request) return { ok: false, code: "E_PAIR_UNKNOWN" };
    // 头像与短 ID 都从 nodeId 派生，而 nodeId 必须与公钥对得上——这里再校一次，
    // 免得中间人拿别人的公钥配一个自己编的 nodeId，让两端「比头像」比了个假的。
    if (nodeIdOf(request.publicKey) !== request.nodeId) {
      this.inboundRequests.delete(nodeId);
      this.guard.recordFailure(nodeId, this.now());
      this.options.log?.(`fabric pair rejected: nodeId does not match public key (${nodeId})`);
      return { ok: false, code: "E_PAIR_SAS_MISMATCH" };
    }
    this.inboundRequests.delete(nodeId);
    if (!accept) {
      // 记下拒绝：发起方下一次探测（peer.status）会收到 denied，立刻停等并提示用户。
      this.deniedRequests.set(nodeId, this.now());
      this.options.log?.(`fabric pair request from ${nodeId} rejected`);
      return { ok: true };
    }
    const peer = savePeer(this.options.agentDir, {
      nodeId: request.nodeId,
      name: name?.trim() || request.name,
      address: request.address,
      // 记的是对端握手时的源端口：同机双实例、临时端口场景下猜 7788 会连错。
      port: request.port || FABRIC_DEFAULT_PORT,
      grants,
      features: [...FABRIC_FEATURES],
      appVersion: this.options.appVersion ?? "",
      lastSeenAt: this.now(),
    });
    this.markPaired(peer.nodeId);
    this.dispatcher.resetConnection(peer.nodeId);
    return { ok: true, peer };
  }

  /**
   * 出站请求的收尾：对端点允许后会开始接受正常握手，这里探一次成功就落盘。
   * 用「探一次」而不是等推送，是因为未配对连接上没有可信的事件通道。
   */
  async resolveOutboundPairings(): Promise<{ resolved: string[]; denied: string[] }> {
    this.prunePairRequests();
    const resolved: string[] = [];
    const denied: string[] = [];
    for (const [nodeId, request] of this.outboundRequests) {
      // 「能握手」不等于「已被允许」：未配对连接本来就允许握手（只放行 pair.request）。
      // 所以必须再调一个仅配对后可用的方法，用它来区分「已接受」和「还挂着」。
      const link = await dialFabricLink({
        identity: this.identity,
        peer: { nodeId, address: request.address, port: request.port },
        timeoutMs: 1_500,
        log: this.options.log,
      }).catch(() => null);
      if (!link) continue;
      let status: Record<string, unknown>;
      try {
        status = (await link.call("peer.status", {})) as Record<string, unknown>;
      } catch {
        link.close();
        continue;
      }
      link.close();
      if (status.restricted === true) {
        // 还没被允许（或者已经被明确拒绝）：拒绝就立刻收摊，别让用户等 10 分钟 TTL。
        if (status.denied === true) {
          this.outboundRequests.delete(nodeId);
          this.deniedRequests.set(nodeId, this.now());
          denied.push(nodeId);
        }
        continue;
      }
      // 本机记录的是「本机给对方的档位」：默认只读，提升要重新配对一次。
      savePeer(this.options.agentDir, {
        nodeId,
        name: request.name,
        address: request.address,
        port: request.port,
        grants: "read-only",
        features: [...FABRIC_FEATURES],
        appVersion: this.options.appVersion ?? "",
        lastSeenAt: this.now(),
      });
      this.outboundRequests.delete(nodeId);
      resolved.push(nodeId);
      this.markPaired(nodeId);
      // 必须重建而不是沿用：本侧先拨的那条连接是在对方还没落盘时建的，
      // 它被对端当成「未配对」的受限会话，只有重连才拿得到正常会话。
      this.dispatcher.resetConnection(nodeId);
    }
    return { resolved, denied };
  }

  unpair(nodeId: string): boolean {
    const removed = deletePeer(this.options.agentDir, nodeId);
    // 取消配对立刻断开常驻连接（这是唯一会主动断开的路径）。
    if (removed) {
      this.markUnpaired(nodeId);
      this.dispatcher.keepAlive();
    }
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

  /**
   * 「允许局域网发现」开关：关掉只是不应答匿名扫描（SBF3），
   * 已配对的点名探测（SBF1）照常工作——否则关开关会把已经连着的机器一起弄丢。
   */
  /** 已配对机器也当单播目标：换网段后不用重新填地址，配对过的照旧扫得到。 */
  private pairedAddresses(): string[] {
    try {
      return listPeers(this.options.agentDir).map((peer) => peer.address);
    } catch {
      return [];
    }
  }

  /** 跨网发现目标：返回清洗后的最终清单（去重、限量、非法项直接丢）。 */
  setDiscoveryTargets(raw: unknown): string[] {
    this.discoveryTargets = sanitizeDiscoveryTargets(raw);
    saveDiscoveryTargets(this.options.agentDir, this.discoveryTargets);
    // 清单变了，缓存里那句「没有设备」立刻作废，下一轮扫描就带上新目标。
    this.lastScan = null;
    this.options.log?.(`fabric discovery targets = [${this.discoveryTargets.join(", ")}]`);
    return this.discoveryTargets;
  }

  getDiscoveryTargets(): string[] {
    return [...this.discoveryTargets];
  }

  setDiscoverable(enabled: boolean): boolean {
    this.discoverable = enabled;
    this.options.log?.(`fabric announce ${enabled ? "enabled" : "disabled"}`);
    return this.discoverable;
  }

  isDiscoverable(): boolean {
    return this.discoverable;
  }

  /** 扫一圈局域网；结果缓存几秒，配对时复用同一份（地址只能来自本机广播）。 */
  async nearby(force = false): Promise<NearbyDevice[]> {
    if (!force && this.lastScan && this.now() - this.lastScan.at < FABRIC_SCAN_CACHE_MS) {
      return this.lastScan.devices;
    }
    const devices = await scanLan({
      log: this.options.log,
      // 广播 + 用户填的目标 + 已配对机器的地址：跨网段时只有后两条能通。
      unicastTargets: [...this.discoveryTargets, ...this.pairedAddresses()],
    });
    // 把自己滤掉：同一台机器上的另一个实例也该出现，但本进程自己不该出现在列表里。
    const others = devices.filter((device) => device.nodeId !== this.identity.nodeId);
    this.lastScan = { at: this.now(), devices: others };
    return others;
  }

  /**
   * 从扫描列表里挑一台配对：地址/端口取自本机扫描结果，不接受 UI 传进来的地址
   * （UI 传来的地址等于让前端决定连到哪台机器）。
   */
  async requestPairNearby(
    nodeId: string,
    name?: string,
  ): Promise<{ ok: true; nodeId: string; sas: string } | { ok: false; code: string; reason: string }> {
    const devices = await this.nearby();
    const device = devices.find((item) => item.nodeId === nodeId);
    if (!device) {
      return { ok: false, code: "E_PEER_OFFLINE", reason: "扫描列表里没有这台机器，可能刚断线" };
    }
    return this.requestPairing({
      address: device.address,
      port: device.tcpPort,
      ...(name ? { name } : {}),
    });
  }

  /**
   * 探一次所有已配对机器的在线状态。
   *
   * 只读常驻连接、不现拨：断线期间由 FabricPeerConnection 自己退避重连，
   * 探测再各拨一次只会把对端刷成一堆半开连接。
   */
  private async refreshLoads(): Promise<void> {
    if (this.refreshing || !this.started) return;
    this.refreshing = true;
    try {
      await this.dispatcher.refreshLoads(undefined, { dial: false });
    } catch (error) {
      this.options.log?.(
        `fabric status refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.refreshing = false;
    }
  }

  snapshot(): {
    nodeId: string;
    /** 本机公钥：配对时对方要抄的就是它（公钥本来就不是秘密）。 */
    publicKey: string;
    displayName: string;
    port: number;
    /** 本机是否在应答局域网扫描。 */
    discoverable: boolean;
    /** 跨网单播点名目标（host 或 host:port）。 */
    discoveryTargets: string[];
    peers: FabricPeer[];
    loads: ReturnType<FabricDispatcher["snapshot"]>["loads"];
    tasks: ReturnType<FabricDispatcher["snapshot"]>["tasks"];
    inboundTasks: ReturnType<FabricDispatcher["snapshot"]>["inboundTasks"];
  } {
    const snap = this.dispatcher.snapshot();
    return {
      nodeId: this.identity.nodeId,
      publicKey: this.identity.publicKey,
      displayName: this.displayName(),
      port: this.port,
      discoverable: this.discoverable,
      discoveryTargets: this.discoveryTargets,
      ...snap,
    };
  }

  async dispatch(input: SubmitInput): Promise<Awaited<ReturnType<FabricDispatcher["submit"]>>> {
    return this.dispatcher.submit(input);
  }

  /** 续跑：在同一个远端会话上补一句话继续干 —— 跨平台复杂任务的循环入口。 */
  followup(input: FollowupInput): Promise<FollowupResult> {
    return this.dispatcher.followup(input);
  }

  /** 收尾：主动释放远端续跑会话（不占用对端磁盘等 TTL）。 */
  closeSession(sessionId: string): Promise<{ ok: boolean; closed: boolean }> {
    return this.dispatcher.closeSession(sessionId);
  }

  /** 本机用户掐掉一个正在替对端跑的入站任务（面板上的「中断」）。 */
  cancelInbound(taskId: string): { cancelled: boolean } {
    return this.dispatcher.cancelInbound(taskId);
  }

  /** 断线对账：重连后第一件事，先问对端干完没有，再谈重派。 */
  async reconcile(): Promise<{ lost: string[]; done: string[] }> {
    return this.dispatcher.reconcile();
  }

  /** 磁盘清理：无主产物 24h、有主 7 天、终态任务记录 24h。 */
  async sweep(now = this.now()): Promise<{ artifacts: number; tasks: number; sessions: number }> {
    const referenced = new Set<string>();
    for (const ledger of [this.outbound, this.inbound]) {
      for (const sha of ledger.references()) referenced.add(sha);
    }
    const artifacts = this.artifacts.sweep(referenced, now).removed;
    const tasks =
      this.outbound.prune(FABRIC_TASK_RETENTION_MS, now) +
      this.inbound.prune(FABRIC_TASK_RETENTION_MS, now);
    const sessions = (await this.dispatcher.sweepSessions(now)).length;
    void ARTIFACT_REFERENCED_TTL_MS;
    return { artifacts, tasks, sessions };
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

  /**
   * 取回某个任务的 diff 文本（面板展示 / 导出用）。
   * 有上限：diff 再大也不该把 WebView 撑死，超了就截断并标记。
   */
  diffFor(taskId: string, limit = FABRIC_DIFF_PREVIEW_BYTES): {
    taskId: string;
    text: string;
    bytes: number;
    truncated: boolean;
    files: string[];
  } | null {
    const record = this.outbound.get(taskId);
    if (!record?.diffRef) return null;
    try {
      const data = this.artifacts.read(record.diffRef);
      const truncated = data.length > limit;
      return {
        taskId,
        text: data.subarray(0, limit).toString("utf8"),
        bytes: data.length,
        truncated,
        files: [...record.files],
      };
    } catch {
      return null;
    }
  }

  /**
   * 把某个任务的远端改动应用到本机仓库。默认只做 dry-run —— 写别人仓库这件事，
   * 必须由用户点第二次确认，不能因为「反正能干净应用」就自动落。
   */
  async applyDiff(input: {
    taskId: string;
    repo?: string;
    dryRun?: boolean;
  }): Promise<ApplyPatchResult> {
    const record = this.outbound.get(input.taskId);
    if (!record) {
      return { ok: false, code: "E_TASK_UNKNOWN", message: "没有这个任务" };
    }
    if (!record.diffRef) {
      return { ok: false, code: "E_PATCH_EMPTY", message: "这个任务没有改动可应用" };
    }
    const repo = input.repo?.trim() || record.workspaceHint;
    if (!repo) {
      return { ok: false, code: "E_NOT_A_REPO", message: "不知道该应用到哪个仓库（任务没有记录工作区）" };
    }
    let patch: Buffer;
    try {
      patch = this.artifacts.read(record.diffRef);
    } catch {
      return { ok: false, code: "E_PATCH_EMPTY", message: "diff 产物已被清理，无法应用" };
    }
    const result = await applyPatchToRepo({
      repo,
      patch,
      dryRun: input.dryRun !== false,
      log: this.options.log,
    });
    this.options.log?.(
      `fabric apply ${input.taskId} -> ${repo}: ${result.ok ? "ok" : result.code}`,
    );
    return result;
  }

  isTerminal(taskId: string): boolean {
    const record = this.outbound.get(taskId);
    return record ? isTerminalState(record.state) : false;
  }
}

