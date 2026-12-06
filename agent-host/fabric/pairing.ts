/**
 * 配对与身份：X25519 身份密钥 + ECDH 派生会话密钥 + 6 位 SAS 人工比对。
 *
 * 为什么不是「共享密钥配对码」：
 *   ECDH 能保证密钥从不经过网络，配对码一旦被看到就等于永久身份泄露。
 *   这里落盘的只有公钥/私钥（私钥单独 identity.json，0600），peer 记录里没有密钥。
 *
 * 配对流程（1 RTT + 用户看一眼）：
 *   双方交换 nodeId + 公钥 → 各自 ECDH 得到同一个 sharedSecret → 各自派生出同一个
 *   6 位 SAS → 两端屏幕显示相同数字才点「允许」→ 落盘 peer。
 *   SAS 一致就证明没有中间人（中间人会让两边算出不同的 secret）。
 */
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const NODE_ID_LEN = 16;
/**
 * 配对窗口：超时即作废，避免窗口一直开着等人误点。
 * 10 分钟是因为「点一下就发请求」是异步投递——对端人可能正在开会，
 * 60 秒的窗口意味着你得守在屏幕前反复点，那就退回了手抄流程。
 */
export const PAIRING_WINDOW_MS = 600_000;
/** 同一对端连续 3 次 SAS 不符就锁 5 分钟，防爆破 6 位码（100 万种，3 次/5 分钟足够）。 */
export const PAIRING_MAX_FAILURES = 3;
export const PAIRING_LOCKOUT_MS = 5 * 60_000;
/** 锁表的墓碑：过期的记录在这里留一会儿就清掉，避免 Map 无限长。 */
const PAIRING_STATE_TTL_MS = 30 * 60_000;

export class PairingError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PairingError";
    this.code = code;
  }
}

export interface FabricIdentity {
  nodeId: string;
  /** SPKI DER 的 base64，可公开。 */
  publicKey: string;
  /** PKCS8 DER 的 base64，绝不外发。 */
  privateKey: string;
  createdAt: number;
}

export function identityPath(agentDir: string): string {
  return join(agentDir, "fabric", "identity.json");
}

let overridePath: string | null = null;

export function setIdentityPathForTest(path: string | null): void {
  overridePath = path;
}

function resolvePath(agentDir: string): string {
  return overridePath ?? identityPath(agentDir);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** nodeId = sha256(SPKI) 前 16 位十六进制；公钥换了 nodeId 就换，天然绑定。 */
export function nodeIdOf(publicKeyBase64: string): string {
  return createHash("sha256")
    .update(Buffer.from(publicKeyBase64, "base64"))
    .digest("hex")
    .slice(0, NODE_ID_LEN);
}

function validateIdentity(raw: unknown): FabricIdentity {
  if (!isRecord(raw)) throw new PairingError("E_INVALID_PARAMS", "identity must be an object");
  const publicKey = typeof raw.publicKey === "string" ? raw.publicKey : "";
  const privateKey = typeof raw.privateKey === "string" ? raw.privateKey : "";
  if (!publicKey || !privateKey) {
    throw new PairingError("E_INVALID_PARAMS", "identity is missing key material");
  }
  // 私钥与公钥必须成对：用私钥导出公钥再比，防止手改文件后静默用错身份。
  const derived = createPublicKey(
    createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" }),
  )
    .export({ type: "spki", format: "der" })
    .toString("base64");
  if (derived !== publicKey) {
    throw new PairingError("E_INVALID_PARAMS", "identity key pair mismatch");
  }
  const nodeId = nodeIdOf(publicKey);
  if (typeof raw.nodeId === "string" && raw.nodeId !== nodeId) {
    throw new PairingError("E_INVALID_PARAMS", "identity nodeId does not match its public key");
  }
  return {
    nodeId,
    publicKey,
    privateKey,
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : Date.now(),
  };
}

export function createIdentity(now = Date.now()): FabricIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const publicDer = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const privateDer = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  return { nodeId: nodeIdOf(publicDer), publicKey: publicDer, privateKey: privateDer, createdAt: now };
}

/** 首次运行生成本机身份；之后原样读回（跨版本不重生成，否则已配对机器全部失联）。 */
export function loadOrCreateIdentity(agentDir: string, now = Date.now()): FabricIdentity {
  const file = resolvePath(agentDir);
  if (existsSync(file)) {
    try {
      return validateIdentity(JSON.parse(readFileSync(file, "utf8")) as unknown);
    } catch {
      // 文件损坏才重建；重建后 nodeId 会变，peers 需要重新配对，这是唯一可接受的代价。
    }
  }
  const identity = createIdentity(now);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(identity, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
  if (process.platform !== "win32") {
    try {
      chmodSync(file, 0o600);
    } catch {
      // 收紧失败不致命：目录本身在用户主目录下。
    }
  }
  return identity;
}

/** X25519 ECDH：两端算出的 secret 相同，且任何一方都无法指定它（防弱密钥）。 */
export function deriveSharedSecret(identity: FabricIdentity, peerPublicKeyBase64: string): Buffer {
  let secret: Buffer;
  try {
    secret = diffieHellman({
      privateKey: createPrivateKey({
        key: Buffer.from(identity.privateKey, "base64"),
        format: "der",
        type: "pkcs8",
      }),
      publicKey: createPublicKey({
        key: Buffer.from(peerPublicKeyBase64, "base64"),
        format: "der",
        type: "spki",
      }),
    });
  } catch {
    throw new PairingError("E_INVALID_PARAMS", "peer public key is not a valid X25519 SPKI key");
  }
  if (secret.length !== 32 || secret.every((byte) => byte === 0)) {
    throw new PairingError("E_INVALID_PARAMS", "peer public key produces a degenerate shared secret");
  }
  return secret;
}

function sortedPair(nodeIdA: string, nodeIdB: string): [string, string] {
  return nodeIdA <= nodeIdB ? [nodeIdA, nodeIdB] : [nodeIdB, nodeIdA];
}

/**
 * 6 位 SAS：两端算出同一个值。
 * 绑定到双方的 nodeId，所以同一个 secret 在不同对端组合下 SAS 不同。
 */
export function deriveSas(sharedSecret: Buffer, nodeIdA: string, nodeIdB: string): string {
  const [lo, hi] = sortedPair(nodeIdA, nodeIdB);
  const digest = createHash("sha256")
    .update(sharedSecret)
    .update(lo)
    .update(hi)
    .digest();
  const value = digest.readUInt32BE(0) % 1_000_000;
  return String(value).padStart(6, "0");
}

export interface FabricSessionKeys {
  /** 发起方 A → 接收方 B 的 HMAC 密钥。 */
  aToB: Buffer;
  /** 接收方 B → 发起方 A 的 HMAC 密钥（方向分开，防反射攻击）。 */
  bToA: Buffer;
}

/** HKDF 派生两个方向的会话密钥：ECDH 原始 secret 不当密钥直接用。 */
export function deriveSessionKeys(
  sharedSecret: Buffer,
  nodeIdA: string,
  nodeIdB: string,
): FabricSessionKeys {
  const [lo, hi] = sortedPair(nodeIdA, nodeIdB);
  const salt = Buffer.from(`${lo}:${hi}`, "utf8");
  const aToB = Buffer.from(hkdfSync("sha256", sharedSecret, salt, Buffer.from("fabric/a2b", "utf8"), 32));
  const bToA = Buffer.from(hkdfSync("sha256", sharedSecret, salt, Buffer.from("fabric/b2a", "utf8"), 32));
  return { aToB, bToA };
}

/**
 * 帧加密密钥（AES-256-GCM）。
 *
 * 和握手 MAC 的密钥分开派生：同一把密钥既做认证又做加密，是「一次泄露全盘皆输」的典型写法。
 * c2s = 拨号方 → 监听方，s2c = 反方向；两端都按同一组 nodeId 排序派生，谁拨谁听不影响结果。
 */
export function deriveFrameKeys(
  sharedSecret: Buffer,
  nodeIdA: string,
  nodeIdB: string,
): { c2s: Buffer; s2c: Buffer } {
  const [lo, hi] = sortedPair(nodeIdA, nodeIdB);
  const salt = Buffer.from(`${lo}:${hi}`, "utf8");
  return {
    c2s: Buffer.from(hkdfSync("sha256", sharedSecret, salt, Buffer.from("fabric/enc/c2s", "utf8"), 32)),
    s2c: Buffer.from(hkdfSync("sha256", sharedSecret, salt, Buffer.from("fabric/enc/s2c", "utf8"), 32)),
  };
}

/** 连接握手用的一次性挑战：nonce 由验证方随机出，响应方用自己方向的密钥算 MAC。 */
export function challengeMac(key: Buffer, nonce: Buffer, nodeId: string): string {
  return createHmac("sha256", key).update(nonce).update(nodeId).digest("hex");
}

export function verifyChallengeMac(
  key: Buffer,
  nonce: Buffer,
  nodeId: string,
  mac: string,
): boolean {
  const expected = Buffer.from(challengeMac(key, nonce, nodeId), "hex");
  const actual = Buffer.from(typeof mac === "string" ? mac : "", "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(expected, actual);
}

export function newNonce(): Buffer {
  return randomBytes(32);
}

export type PairConfirmResult =
  | { ok: true; sharedSecret: Buffer; keys: FabricSessionKeys }
  | { ok: false; code: "E_PAIR_WINDOW_CLOSED" | "E_PAIR_SAS_MISMATCH" | "E_PAIR_LOCKED" };

export interface PairingSessionOptions {
  windowMs?: number;
}

/**
 * 一次配对会话。
 *
 * 注意时序：SAS 只在确认识别码时被用到，确认成功才应写 peer 记录；
 * 失败不写任何持久化状态，因此「点了拒绝」等价于什么都没发生。
 */
export class PairingSession {
  readonly remoteNodeId: string;
  readonly remotePublicKey: string;
  readonly sas: string;
  readonly expiresAt: number;
  readonly sharedSecret: Buffer;
  private readonly keys: FabricSessionKeys;
  private failures = 0;
  private closed = false;

  constructor(
    identity: FabricIdentity,
    remoteNodeId: string,
    remotePublicKey: string,
    now = Date.now(),
    options: PairingSessionOptions = {},
  ) {
    const window = options.windowMs ?? PAIRING_WINDOW_MS;
    this.remoteNodeId = remoteNodeId;
    this.remotePublicKey = remotePublicKey;
    this.sharedSecret = deriveSharedSecret(identity, remotePublicKey);
    this.sas = deriveSas(this.sharedSecret, identity.nodeId, remoteNodeId);
    this.keys = deriveSessionKeys(this.sharedSecret, identity.nodeId, remoteNodeId);
    this.expiresAt = now + window;
  }

  sessionKeys(): FabricSessionKeys {
    return this.keys;
  }

  isExpired(now = Date.now()): boolean {
    return now > this.expiresAt;
  }

  /** 会话已被烧掉：确认成功、被拒绝、或失败次数用尽。 */
  isClosed(): boolean {
    return this.closed;
  }

  /** 用户点了「允许」并（可选）比对过 SAS。 */
  confirm(input: { sas?: string }, now = Date.now()): PairConfirmResult {
    if (this.closed) return { ok: false, code: "E_PAIR_WINDOW_CLOSED" };
    if (this.isExpired(now)) return { ok: false, code: "E_PAIR_WINDOW_CLOSED" };
    const expected = input.sas == null ? null : String(input.sas).replace(/\s+/g, "");
    if (expected !== null && expected !== this.sas) {
      this.failures += 1;
      if (this.failures >= PAIRING_MAX_FAILURES) {
        // 会话级锁没有意义（窗口 60s < 锁 5min），锁交给 PairingGuard。
        this.closed = true;
        return { ok: false, code: "E_PAIR_LOCKED" };
      }
      return { ok: false, code: "E_PAIR_SAS_MISMATCH" };
    }
    this.closed = true;
    return { ok: true, sharedSecret: this.sharedSecret, keys: this.keys };
  }

  reject(): void {
    this.closed = true;
    this.failures = 0;
  }
}

interface LockState {
  failures: number;
  lockedUntil: number;
  updatedAt: number;
}

/** 以 nodeId 为维度的失败计数：换一台机器配对不该被另一台的失败连累。 */
export class PairingGuard {
  private readonly state = new Map<string, LockState>();

  lockedUntil(nodeId: string): number {
    return this.state.get(nodeId)?.lockedUntil ?? 0;
  }

  recordFailure(nodeId: string, now = Date.now()): void {
    const current = this.state.get(nodeId) ?? { failures: 0, lockedUntil: 0, updatedAt: now };
    const failures = current.failures + 1;
    this.state.set(nodeId, {
      failures,
      lockedUntil: failures >= PAIRING_MAX_FAILURES ? now + PAIRING_LOCKOUT_MS : 0,
      updatedAt: now,
    });
    this.prune(now);
  }

  reset(nodeId: string): void {
    this.state.delete(nodeId);
  }

  private prune(now: number): void {
    for (const [nodeId, value] of this.state) {
      if (now - value.updatedAt > PAIRING_STATE_TTL_MS && value.lockedUntil < now) {
        this.state.delete(nodeId);
      }
    }
  }
}
