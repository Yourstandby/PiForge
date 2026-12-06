/**
 * 跨机字节流：把 Agent Host 的 NDJSON 帧搬到 net.Socket 上（0 新依赖）。
 *
 * 握手（1.5 RTT，X25519 ECDH + 双向 HMAC 挑战）：
 *   C -> S  hello{nodeId, publicKey, nonce, features}
 *   S -> C  hello_ok{nodeId, publicKey, nonce, mac = HMAC(b2a, clientNonce|serverNodeId), features}
 *   C -> S  auth{mac = HMAC(a2b, serverNonce|clientNodeId)}
 *   S -> C  auth_ok{features, crypto}   // 能力交集 + 是否启用逐帧加密
 * 两侧都必须证明自己握有私钥：单边认证等于给了中间人一张入场券。
 *
 * 加密（auth_ok 之后，双方都声明 gcm2 才启用）：每帧 AES-256-GCM + 单调序号，
 * 既防窃听也防篡改/重放。没有这一步，同一网段的任何人都能读到 prompt、代码和 diff。
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { FABRIC_FEATURES, type FabricFeature } from "../../contract/domains/fabric.ts";
import { negotiateCapabilities } from "../../contract/protocol.ts";
import {
  challengeMac,
  deriveFrameKeys,
  deriveSessionKeys,
  deriveSharedSecret,
  nodeIdOf,
  verifyChallengeMac,
  type FabricIdentity,
} from "./pairing.ts";

export const FABRIC_HELLO_TIMEOUT_MS = 5_000;
/** 逐帧加密的协商标识：双方 hello/hello_ok/auth_ok 都声明它才启用，否则退回明文。 */
export const FABRIC_CRYPTO_V2 = "gcm2";
/** 加密帧的 type：单字母前缀，避免和握手帧撞名。 */
const ENC_FRAME_TYPE = "e";
export const FABRIC_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const FABRIC_CALL_TIMEOUT_MS = 30_000;
/** 重连退避：500ms 起，翻倍到 10s，永不放弃（只有 stop() 停）。 */
export const FABRIC_RECONNECT_BASE_MS = 500;
export const FABRIC_RECONNECT_MAX_MS = 10_000;

export class FabricTransportError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FabricTransportError";
    this.code = code;
  }
}

export interface FabricLink {
  readonly nodeId: string;
  readonly features: FabricFeature[];
  readonly appVersion: string;
  readonly connected: boolean;
  /** timeoutMs 缺省用 FABRIC_CALL_TIMEOUT_MS；探测类调用要显式给短的。 */
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  /** 主动推一个帧（服务端把任务完成事件推给发起方时用）。 */
  send(frame: Record<string, unknown>): void;
  /** 接收对端推来的事件帧（task_done / task_failed），返回取消订阅。 */
  onEvent(handler: (frame: Record<string, unknown>) => void): () => void;
  close(): void;
}

type Frame = Record<string, unknown>;

function isFrame(value: unknown): value is Frame {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 一帧的 AES-256-GCM 收发器。
 *
 * 序号进 AAD 且必须严格递增：攻击者没有密钥改不了序号，把某一帧原样重放一遍也会因为
 * 「序号不大于上次」被拒（TCP 保序，所以不需要滑动窗口）。
 */
export interface FrameCipher {
  seal(frame: Frame): Frame;
  open(frame: Frame): Frame;
}

export function createFrameCipher(options: {
  sharedSecret: Buffer;
  localNodeId: string;
  remoteNodeId: string;
  role: "client" | "server";
}): FrameCipher {
  const keys = deriveFrameKeys(options.sharedSecret, options.localNodeId, options.remoteNodeId);
  const sendKey = options.role === "client" ? keys.c2s : keys.s2c;
  const recvKey = options.role === "client" ? keys.s2c : keys.c2s;
  let outSeq = 0;
  let inSeq = -1;
  const aad = (seq: number) => Buffer.from("fabric/frame/" + seq, "utf8");
  return {
    seal(frame) {
      const seq = outSeq;
      outSeq += 1;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", sendKey, iv);
      cipher.setAAD(aad(seq));
      const body = Buffer.concat([
        cipher.update(Buffer.from(JSON.stringify(frame), "utf8")),
        cipher.final(),
      ]);
      return {
        type: ENC_FRAME_TYPE,
        seq,
        data: Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64"),
      };
    },
    open(frame) {
      if (frame.type !== ENC_FRAME_TYPE) {
        throw new FabricTransportError("E_PROTOCOL", "expected an encrypted frame");
      }
      const seq = typeof frame.seq === "number" ? frame.seq : -1;
      if (!Number.isInteger(seq) || seq <= inSeq) {
        throw new FabricTransportError("E_PROTOCOL", "encrypted frame sequence rejected");
      }
      const raw = Buffer.from(typeof frame.data === "string" ? frame.data : "", "base64");
      if (raw.length <= 28) throw new FabricTransportError("E_PROTOCOL", "encrypted frame is truncated");
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const body = raw.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", recvKey, iv);
      decipher.setAAD(aad(seq));
      decipher.setAuthTag(tag);
      let plain: Buffer;
      try {
        plain = Buffer.concat([decipher.update(body), decipher.final()]);
      } catch {
        throw new FabricTransportError("E_PROTOCOL", "encrypted frame failed authentication");
      }
      // 认证通过后才推进序号：一条伪造帧不该把后面的真帧全判成重放。
      inSeq = seq;
      const parsed = JSON.parse(plain.toString("utf8")) as unknown;
      if (!isFrame(parsed)) throw new FabricTransportError("E_PROTOCOL", "encrypted frame is not an object");
      return parsed;
    },
  };
}

interface Channel {
  write(frame: Frame): void;
  close(): void;
  onClose(callback: (reason: string) => void): void;
}

/** 一行一个 JSON；按字节缓冲，多字节字符跨包不会切坏。 */
export function createChannel(
  socket: Socket,
  onFrame: (frame: Frame) => void,
  log?: (message: string) => void,
  maxFrameBytes = FABRIC_MAX_FRAME_BYTES,
): Channel {
  let buffer: Buffer = Buffer.alloc(0);
  let closed = false;
  const closeListeners: ((reason: string) => void)[] = [];
  const die = (reason: string) => {
    if (closed) return;
    closed = true;
    socket.destroy();
    for (const listener of closeListeners) listener(reason);
  };
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      const index = buffer.indexOf(0x0a);
      if (index < 0) {
        if (buffer.length > maxFrameBytes) {
          log?.("fabric frame too large, closing");
          die("frame too large");
        }
        return;
      }
      if (index > maxFrameBytes) {
        die("frame too large");
        return;
      }
      const line = buffer.subarray(0, index).toString("utf8");
      buffer = buffer.subarray(index + 1);
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      if (isFrame(parsed)) onFrame(parsed);
    }
  });
  socket.on("close", () => die("socket closed"));
  socket.on("error", (error) => die(error.message));
  return {
    write(frame) {
      if (closed) return;
      socket.write(`${JSON.stringify(frame)}\n`);
    },
    close() {
      die("closed locally");
    },
    onClose(callback) {
      if (closed) {
        callback("already closed");
        return;
      }
      closeListeners.push(callback);
    },
  };
}

function nonceOf(frame: Frame): Buffer {
  const nonce = typeof frame.nonce === "string" ? Buffer.from(frame.nonce, "base64") : Buffer.alloc(0);
  if (nonce.length !== 32) throw new FabricTransportError("E_PROTOCOL", "bad nonce");
  return nonce;
}

function featuresOf(frame: Frame): string[] {
  return Array.isArray(frame.features)
    ? frame.features.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * 一条已连通的链路的全部运行时状态：握手等待队列、请求表、入站调用处理。
 *
 * 握手和正常请求共用同一个 onFrame 入口——否则握手期间到达的帧会丢，
 * 表现就是「连上了但偶尔超时」这种最难查的毛病。
 */
class LinkCore {
  readonly channel: Channel;
  readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private inbox: Frame[] = [];
  private waiters: ((frame: Frame) => void)[] = [];
  private closeHandlers: ((reason: string) => void)[] = [];
  private seq = 0;
  private readonly eventHandlers = new Set<(frame: Record<string, unknown>) => void>();
  closed = false;
  nodeId = "";
  features: FabricFeature[] = [];
  appVersion = "";

  private readonly onInboundCall: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** 握手完成后装上；null = 这条链路走明文（对端是老版本）。 */
  private cipher: FrameCipher | null = null;
  private readonly log?: (message: string) => void;

  // 注意：不用参数属性（constructor(private x)）——node 的类型擦除模式不支持。
  constructor(
    socket: Socket,
    onInboundCall: (method: string, params: Record<string, unknown>) => Promise<unknown>,
    log?: (message: string) => void,
  ) {
    this.onInboundCall = onInboundCall;
    this.log = log;
    this.channel = createChannel(socket, (frame) => void this.dispatch(frame), log);
    this.channel.onClose((reason) => {
      this.closed = true;
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new FabricTransportError("E_PEER_OFFLINE", `link lost: ${reason}`));
      }
      this.pending.clear();
      for (const handler of this.closeHandlers) handler(reason);
    });
  }

  onClose(callback: (reason: string) => void): void {
    this.closeHandlers.push(callback);
  }

  /** 握手谈成之后启用：之后两个方向的所有帧都走 GCM。 */
  enableCipher(cipher: FrameCipher): void {
    this.cipher = cipher;
  }

  /** 唯一的出站入口：加不加密只在这里判断一次，别的分支不许直接写 socket。 */
  private writeFrame(frame: Frame): void {
    this.channel.write(this.cipher ? this.cipher.seal(frame) : frame);
  }

  private async dispatch(rawFrame: Frame): Promise<void> {
    let frame = rawFrame;
    if (this.cipher) {
      try {
        frame = this.cipher.open(rawFrame);
      } catch (error) {
        // 认证失败 / 序号不对：这条链路已经不可信，断开让常驻连接重连。
        this.log?.("fabric frame rejected: " + (error instanceof Error ? error.message : String(error)));
        this.channel.close();
        return;
      }
    }
    if (frame.type === "call_result") {
      const id = typeof frame.id === "string" ? frame.id : "";
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      if (frame.ok === true) {
        waiter.resolve(frame.result ?? null);
      } else {
        const error = isFrame(frame.error) ? frame.error : {};
        waiter.reject(
          new FabricTransportError(
            typeof error.code === "string" ? error.code : "E_CALL_FAILED",
            typeof error.message === "string" ? error.message : "call failed",
          ),
        );
      }
      return;
    }
    if (frame.type === "call") {
      const id = typeof frame.id === "string" ? frame.id : "";
      const method = typeof frame.method === "string" ? frame.method : "";
      const params = isFrame(frame.params) ? frame.params : {};
      try {
        const result = await this.onInboundCall(method, params);
        this.writeFrame({ type: "call_result", id, ok: true, result: result ?? null });
      } catch (error) {
        this.writeFrame({
          type: "call_result",
          id,
          ok: false,
          error: {
            code: error instanceof FabricTransportError ? error.code : "E_CALL_FAILED",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return;
    }
    if (frame.type === "ping") {
      this.writeFrame({ type: "pong", nonce: frame.nonce });
      return;
    }
    if (frame.type === "event") {
      // 事件帧不参与握手等待队列：它是任务级通知，跟握手无关。
      const payload = isFrame(frame.event) ? frame.event : frame;
      for (const handler of this.eventHandlers) handler(payload);
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(frame);
      return;
    }
    this.inbox.push(frame);
  }

  next(predicate: (frame: Frame) => boolean, timeoutMs: number, label: string): Promise<Frame> {
    for (let index = 0; index < this.inbox.length; index += 1) {
      if (predicate(this.inbox[index])) return Promise.resolve(this.inbox.splice(index, 1)[0]);
    }
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const position = this.waiters.indexOf(waiter);
        if (position >= 0) this.waiters.splice(position, 1);
        reject(new FabricTransportError("E_HELLO_TIMEOUT", `timed out waiting for ${label}`));
      }, timeoutMs);
      timer.unref?.();
      const waiter = (frame: Frame) => {
        if (!predicate(frame)) {
          this.inbox.push(frame);
          this.waiters.push(waiter);
          return;
        }
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiters.push(waiter);
    });
  }

  call(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new FabricTransportError("E_PEER_OFFLINE", "link closed"));
    }
    this.seq += 1;
    const id = String(this.seq);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FabricTransportError("E_CALL_TIMEOUT", `call ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.writeFrame({ type: "call", id, method, params });
    });
  }

  link(): FabricLink {
    // eslint 不允许 this 别名；getter 需要闭包内稳定引用，故局部常量 + 显式豁免。
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return {
      get nodeId() {
        return self.nodeId;
      },
      get features() {
        return self.features;
      },
      get appVersion() {
        return self.appVersion;
      },
      get connected() {
        return !self.closed;
      },
      call: (method, params = {}, timeoutMs) =>
        self.call(method, params, timeoutMs ?? FABRIC_CALL_TIMEOUT_MS),
      send: (frame) => self.writeFrame(frame),
      onEvent: (handler) => {
        self.eventHandlers.add(handler);
        return () => self.eventHandlers.delete(handler);
      },
      close: () => self.channel.close(),
    };
  }
}

export interface FabricCaller {
  /** 握手阶段认证出来的对端 nodeId——方法分发必须用它，不能信 params 里的自报身份。 */
  nodeId: string;
  /** 已配对的对端公钥（握手时拿到，可用于配对时落盘）。 */
  publicKey: string;
  /** 未配对的通知请求：这种连接只允许 pair.request 一个方法。 */
  restricted: boolean;
  /** 对端 TCP 地址与端口（配对时要记下来，之后主动连回去）。 */
  address: string;
  port: number;
}

/** 未配对连接上唯一被允许的方法：对方发起的配对请求。 */
export const FABRIC_PAIR_METHOD = "pair.request";

export interface PairRequestInfo {
  nodeId: string;
  publicKey: string;
  name: string;
  address: string;
  /** 对端握手时的源端口（临时端口，通常不是监听端口）。 */
  port: number;
  /** 对端自报的监听端口：源端口不能用来回连。 */
  claimedPort: number;
}

export interface AcceptLinkOptions {
  socket: Socket;
  identity: FabricIdentity;
  /** 只有已配对的 nodeId 才应答；未知对端一律 hello_error 并断开。 */
  isPaired: (nodeId: string) => boolean;
  /**
   * 未配对对端的配对请求入口。给了它就允许「受限会话」——只接受 pair.request，
   * 其余方法一律 E_UNAUTHORIZED；不给就与以前一样在握手阶段直接拒绝。
   */
  onPairRequest?: (info: PairRequestInfo) => Promise<unknown>;
  /**
   * 受限会话上额外放行的方法（目前只有 peer.status）。
   * 发起方靠它区分「还挂着 / 被拒了 / 已成」，否则只能干等 TTL 过期。
   */
  onRestrictedCall?: (
    method: string,
    params: Record<string, unknown>,
    caller: FabricCaller,
  ) => Promise<unknown>;
  onCall: (method: string, params: Record<string, unknown>, caller: FabricCaller) => Promise<unknown>;
  appVersion?: string;
  log?: (message: string) => void;
  /** false = 不提供逐帧加密（只给兼容性测试用；生产永远开）。 */
  crypto?: boolean;
}

/** 服务端：接受入站连接并完成握手。 */
export async function acceptFabricLink(options: AcceptLinkOptions): Promise<FabricLink> {
  const caller: FabricCaller = {
    nodeId: "",
    publicKey: "",
    restricted: false,
    address: options.socket.remoteAddress ?? "",
    port: options.socket.remotePort ?? 0,
  };
  const cryptoAllowed = options.crypto !== false;
  const core = new LinkCore(
    options.socket,
    (method, params) => {
      // 「是否已配对」必须每次调用现判，不能在握手时定死：
      // 常驻连接是双方都可能抢先拨出去的，先拨的那一端握手时对方还没落盘，
      // 定死就会把这条连接永久锁成受限会话——表现是配对成功后对方一直显示离线。
      caller.restricted = caller.nodeId === "" || !options.isPaired(caller.nodeId);
      if (caller.restricted) {
        if (method === "peer.status" && options.onRestrictedCall) {
          return options.onRestrictedCall(method, params, caller);
        }
        if (method !== FABRIC_PAIR_METHOD) {
          throw new FabricTransportError("E_UNAUTHORIZED", "only pair.request is allowed before pairing");
        }
        if (!options.onPairRequest) {
          throw new FabricTransportError("E_UNAUTHORIZED", "pairing requests are disabled");
        }
        return options.onPairRequest({
          nodeId: caller.nodeId,
          publicKey: caller.publicKey,
          name: typeof params.name === "string" ? params.name.slice(0, 60) : "",
          address: caller.address,
          port: caller.port,
          claimedPort:
            typeof params.port === "number" && Number.isInteger(params.port) ? params.port : 0,
        });
      }
      return options.onCall(method, params, caller);
    },
    options.log,
  );
  try {
    const hello = await core.next((frame) => frame.type === "hello", FABRIC_HELLO_TIMEOUT_MS, "hello");
    const remoteNodeId = typeof hello.nodeId === "string" ? hello.nodeId : "";
    const remotePublicKey = typeof hello.publicKey === "string" ? hello.publicKey : "";
    if (!/^[0-9a-f]{16}$/.test(remoteNodeId) || nodeIdOf(remotePublicKey) !== remoteNodeId) {
      core.channel.write({ type: "hello_error", code: "E_PROTOCOL", message: "nodeId does not match public key" });
      core.channel.close();
      throw new FabricTransportError("E_PROTOCOL", "nodeId does not match public key");
    }
    const paired = options.isPaired(remoteNodeId);
    if (!paired && !options.onPairRequest) {
      core.channel.write({ type: "hello_error", code: "E_PEER_UNKNOWN", message: "peer is not paired" });
      core.channel.close();
      throw new FabricTransportError("E_PEER_UNKNOWN", "peer is not paired");
    }
    const clientNonce = nonceOf(hello);
    const secret = deriveSharedSecret(options.identity, remotePublicKey);
    const keys = deriveSessionKeys(secret, remoteNodeId, options.identity.nodeId);
    const serverNonce = randomBytes(32);
    core.channel.write({
      type: "hello_ok",
      nodeId: options.identity.nodeId,
      publicKey: options.identity.publicKey,
      nonce: serverNonce.toString("base64"),
      mac: challengeMac(keys.bToA, clientNonce, options.identity.nodeId),
      appVersion: options.appVersion ?? "",
      features: FABRIC_FEATURES,
      ...(cryptoAllowed ? { crypto: FABRIC_CRYPTO_V2 } : {}),
    });
    const auth = await core.next((frame) => frame.type === "auth", FABRIC_HELLO_TIMEOUT_MS, "auth");
    const mac = typeof auth.mac === "string" ? auth.mac : "";
    if (!verifyChallengeMac(keys.aToB, serverNonce, remoteNodeId, mac)) {
      core.channel.write({ type: "hello_error", code: "E_UNAUTHORIZED", message: "bad challenge response" });
      core.channel.close();
      throw new FabricTransportError("E_UNAUTHORIZED", "bad challenge response");
    }
    caller.nodeId = remoteNodeId;
    caller.publicKey = remotePublicKey;
    caller.restricted = !paired;
    core.nodeId = remoteNodeId;
    core.features = negotiateCapabilities(featuresOf(hello), FABRIC_FEATURES) as FabricFeature[];
    core.appVersion = typeof hello.appVersion === "string" ? hello.appVersion : "";
    const encrypted = cryptoAllowed && hello.crypto === FABRIC_CRYPTO_V2;
    core.channel.write({
      type: "auth_ok",
      features: core.features,
      ...(encrypted ? { crypto: FABRIC_CRYPTO_V2 } : {}),
    });
    // auth_ok 必须是明文（此刻对端还不知道谈没谈成），之后立刻切换。
    if (encrypted) {
      core.enableCipher(
        createFrameCipher({
          sharedSecret: secret,
          localNodeId: options.identity.nodeId,
          remoteNodeId,
          role: "server",
        }),
      );
      options.log?.("fabric link encrypted (AES-256-GCM)");
    }
    return core.link();
  } catch (error) {
    core.channel.close();
    throw error;
  }
}

export interface DialLinkOptions {
  identity: FabricIdentity;
  /** nodeId 可选：配对时还不知道对方是谁，拿到就信、拿到就记。 */
  peer: { nodeId?: string; address: string; port: number };
  appVersion?: string;
  timeoutMs?: number;
  log?: (message: string) => void;
  /** false = 不声明逐帧加密（兼容性测试用；生产永远开）。 */
  crypto?: boolean;
}

/** 客户端：连上去并完成握手，双向证明身份。 */
export async function dialFabricLink(options: DialLinkOptions): Promise<FabricLink> {
  const timeoutMs = options.timeoutMs ?? FABRIC_HELLO_TIMEOUT_MS;
  const socket = netConnect({ host: options.peer.address, port: options.peer.port });
  const cryptoAllowed = options.crypto !== false;
  const core = new LinkCore(socket, async () => {
    throw new FabricTransportError("E_UNSUPPORTED", "this side does not accept inbound calls");
  }, options.log);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new FabricTransportError("E_PEER_OFFLINE", "connect timeout"));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(new FabricTransportError("E_PEER_OFFLINE", error.message));
    });
  });
  try {
    const clientNonce = randomBytes(32);
    core.channel.write({
      type: "hello",
      nodeId: options.identity.nodeId,
      publicKey: options.identity.publicKey,
      nonce: clientNonce.toString("base64"),
      appVersion: options.appVersion ?? "",
      features: FABRIC_FEATURES,
      ...(cryptoAllowed ? { crypto: FABRIC_CRYPTO_V2 } : {}),
    });
    const reply = await core.next(
      (frame) => frame.type === "hello_ok" || frame.type === "hello_error",
      timeoutMs,
      "hello_ok",
    );
    if (reply.type === "hello_error") {
      throw new FabricTransportError(
        typeof reply.code === "string" ? reply.code : "E_PROTOCOL",
        typeof reply.message === "string" ? reply.message : "handshake rejected",
      );
    }
    const serverNodeId = typeof reply.nodeId === "string" ? reply.nodeId : "";
    const serverPublicKey = typeof reply.publicKey === "string" ? reply.publicKey : "";
    if (nodeIdOf(serverPublicKey) !== serverNodeId) {
      throw new FabricTransportError("E_PEER_MISMATCH", "server public key does not match its nodeId");
    }
    if (options.peer.nodeId && serverNodeId !== options.peer.nodeId) {
      throw new FabricTransportError("E_PEER_MISMATCH", "server identity does not match the paired peer");
    }
    const serverNonce = nonceOf(reply);
    const secret = deriveSharedSecret(options.identity, serverPublicKey);
    const keys = deriveSessionKeys(secret, options.identity.nodeId, serverNodeId);
    const mac = typeof reply.mac === "string" ? reply.mac : "";
    if (!verifyChallengeMac(keys.bToA, clientNonce, serverNodeId, mac)) {
      throw new FabricTransportError("E_PEER_MISMATCH", "server failed the challenge");
    }
    core.channel.write({ type: "auth", mac: challengeMac(keys.aToB, serverNonce, options.identity.nodeId) });
    const ok = await core.next((frame) => frame.type === "auth_ok", timeoutMs, "auth_ok");
    core.nodeId = serverNodeId;
    core.features = negotiateCapabilities(featuresOf(ok), FABRIC_FEATURES) as FabricFeature[];
    core.appVersion = typeof reply.appVersion === "string" ? reply.appVersion : "";
    // 两端都声明 gcm2 才算谈成；对端是老版本就退回明文，功能照旧（只是不加密）。
    if (cryptoAllowed && reply.crypto === FABRIC_CRYPTO_V2 && ok.crypto === FABRIC_CRYPTO_V2) {
      core.enableCipher(
        createFrameCipher({
          sharedSecret: secret,
          localNodeId: options.identity.nodeId,
          remoteNodeId: serverNodeId,
          role: "client",
        }),
      );
      options.log?.("fabric link encrypted (AES-256-GCM)");
    }
    return core.link();
  } catch (error) {
    core.channel.close();
    throw error;
  }
}

/**
 * 配对请求（未配对连接）：握手成功后只调 pair.request 一个方法，然后就断开。
 * 返回握手时拿到的对端身份 + 是否已被接受（对端用户点了允许才会成立）。
 */
export async function requestPairing(options: {
  identity: FabricIdentity;
  address: string;
  port: number;
  name: string;
  /** 本机监听端口：对端拿它回连（源端口是临时的，回连会失败）。 */
  listenPort: number;
  timeoutMs?: number;
  log?: (message: string) => void;
}): Promise<{ nodeId: string; publicKey: string; accepted: boolean }> {
  const link = await dialFabricLink({
    identity: options.identity,
    peer: { address: options.address, port: options.port },
    timeoutMs: options.timeoutMs,
    log: options.log,
  });
  try {
    const reply = (await link.call(FABRIC_PAIR_METHOD, {
      name: options.name,
      port: options.listenPort,
    })) as Record<string, unknown>;
    return {
      nodeId: link.nodeId,
      publicKey: reply.publicKey && typeof reply.publicKey === "string" ? reply.publicKey : "",
      accepted: reply.pending === true,
    };
  } finally {
    link.close();
  }
}

export type FabricConnState = "idle" | "online" | "reconnecting" | "manual-off";

export interface FabricPeerConnectionOptions {
  identity: FabricIdentity;
  peer: { nodeId: string; address: string; port: number };
  appVersion?: string;
  onCall?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  log?: (message: string) => void;
  baseMs?: number;
  maxMs?: number;
}

/**
 * 一台已配对机器的长连接：断线自动重连（指数退避，永不放弃），
 * 只有 stop() 才停止——这就是「不手动取消就一直连着」的落点。
 */
export class FabricPeerConnection {
  state: FabricConnState = "idle";
  private link: FabricLink | null = null;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private generation = 0;
  private readonly listeners = new Set<(state: FabricConnState) => void>();
  private readonly eventListeners = new Set<(frame: Record<string, unknown>) => void>();
  private unsubscribeEvents: (() => void) | null = null;

  private readonly options: FabricPeerConnectionOptions;

  constructor(options: FabricPeerConnectionOptions) {
    this.options = options;
  }

  onStateChange(listener: (state: FabricConnState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 订阅对端推来的事件：重连之后自动重新订阅（否则第一次断线就永久收不到通知）。 */
  onEvent(listener: (frame: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private setState(state: FabricConnState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempts = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.setState("manual-off");
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.link?.close();
    this.link = null;
  }

  current(): FabricLink | null {
    return this.link && this.link.connected ? this.link : null;
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const link = this.current();
    if (!link) throw new FabricTransportError("E_PEER_OFFLINE", "peer is not connected");
    return link.call(method, params);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.generation;
    try {
      const link = await dialFabricLink({
        identity: this.options.identity,
        peer: this.options.peer,
        appVersion: this.options.appVersion,
        log: this.options.log,
      });
      if (this.stopped || generation !== this.generation) {
        link.close();
        return;
      }
      this.link = link;
      this.attempts = 0;
      this.setState("online");
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = link.onEvent((frame) => {
        for (const listener of this.eventListeners) listener(frame);
      });
      this.options.log?.(`fabric link up: ${this.options.peer.nodeId}`);
      // 链路断开时不立刻抛弃，交给退避重连决定节奏。
      const check = setInterval(() => {
        if (!link.connected) {
          clearInterval(check);
          if (this.link === link) this.link = null;
          if (!this.stopped) this.schedule();
        }
      }, 500);
      check.unref?.();
    } catch (error) {
      this.options.log?.(
        `fabric link failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!this.stopped && generation === this.generation) this.schedule();
    }
  }

  private schedule(): void {
    if (this.stopped || this.timer) return;
    this.setState("reconnecting");
    const base = this.options.baseMs ?? FABRIC_RECONNECT_BASE_MS;
    const max = this.options.maxMs ?? FABRIC_RECONNECT_MAX_MS;
    const delay = Math.min(max, base * 2 ** this.attempts);
    this.attempts += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
    this.timer.unref?.();
  }
}
