/**
 * 已配对机器（Fabric peer）的持久化。
 *
 * 放在 getAgentDir() = ~/.pi/agent 下，不在安装目录，所以升级 / 重装不丢；
 * 落盘模式照 fleet-store.ts：原子写、单条坏记录不连累整份文件、上限拦截。
 *
 * 这里刻意不存任何密钥：身份私钥单独在 identity.json，会话密钥每次连接用
 * X25519 ECDH 现算，文件泄露不等于身份被冒充。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  FABRIC_GRANTS,
  FABRIC_FEATURES,
  type FabricFeature,
  type FabricGrant,
  type FabricPeer,
} from "../../../contract/domains/fabric.ts";

/** 与 MAX_FLEET_PROFILES / herdr 的 MAX_FLEET 对齐：多机规模在 12 台以内。 */
export const MAX_PEERS = 12;
export const MAX_PEER_NAME_CHARS = 60;
export const MAX_ADDRESS_CHARS = 255;
export const PEERS_SCHEMA = 1 as const;

export class PeerStoreError extends Error {
  code: string;
  constructor(message: string, code = "E_INVALID_PARAMS") {
    super(message);
    this.name = "PeerStoreError";
    this.code = code;
  }
}

export function peersStorePath(agentDir: string): string {
  return join(agentDir, "fabric", "peers.json");
}

let overridePath: string | null = null;

/** 测试钩子：把存储重定向到临时文件。传 null 恢复默认。 */
export function setPeerStorePathForTest(path: string | null): void {
  overridePath = path;
}

function resolvePath(agentDir: string): string {
  return overridePath ?? peersStorePath(agentDir);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function sanitizePeerName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!name) throw new PeerStoreError("peer name is required");
  if (name.length > MAX_PEER_NAME_CHARS) {
    throw new PeerStoreError(`peer name must be at most ${MAX_PEER_NAME_CHARS} characters`);
  }
  return name;
}

export function sanitizeAddress(raw: unknown): string {
  const address = typeof raw === "string" ? raw.trim() : "";
  if (!address) throw new PeerStoreError("peer address is required");
  if (address.length > MAX_ADDRESS_CHARS) {
    throw new PeerStoreError(`peer address must be at most ${MAX_ADDRESS_CHARS} characters`);
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(address)) {
    throw new PeerStoreError("peer address contains unsupported characters");
  }
  return address;
}

export function sanitizePort(raw: unknown): number {
  const port = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PeerStoreError("peer port must be an integer in 1..65535");
  }
  return port;
}

/** 未知档位一律降到只读：宁可少给权限，也不猜。 */
export function sanitizeGrants(raw: unknown): FabricGrant {
  return typeof raw === "string" && (FABRIC_GRANTS as readonly string[]).includes(raw)
    ? (raw as FabricGrant)
    : "read-only";
}

export function sanitizeFeatures(raw: unknown): FabricFeature[] {
  if (!Array.isArray(raw)) return [];
  const wanted = new Set(raw.filter((item): item is string => typeof item === "string"));
  return FABRIC_FEATURES.filter((feature) => wanted.has(feature));
}

export function sanitizeNodeId(raw: unknown): string {
  const nodeId = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{16}$/.test(nodeId)) {
    throw new PeerStoreError("nodeId must be 16 lowercase hex characters");
  }
  return nodeId;
}

interface PeerFile {
  /** 文件里出现过的未知键（未来版本 / 其他来源写的），原样带回。 */
  extras: Record<string, unknown>;
  /** nodeId -> 原始对象（保留未知字段）。 */
  raw: Map<string, Record<string, unknown>>;
  peers: FabricPeer[];
}

function validatePeer(raw: unknown): FabricPeer {
  if (!isRecord(raw)) throw new PeerStoreError("peer must be an object");
  const now = Date.now();
  const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : now;
  return {
    nodeId: sanitizeNodeId(raw.nodeId),
    name: sanitizePeerName(raw.name),
    address: sanitizeAddress(raw.address),
    port: sanitizePort(raw.port),
    grants: sanitizeGrants(raw.grants),
    features: sanitizeFeatures(raw.features),
    appVersion: typeof raw.appVersion === "string" ? raw.appVersion.slice(0, 32) : "",
    pairedAt: typeof raw.pairedAt === "number" ? raw.pairedAt : createdAt,
    createdAt,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : createdAt,
    lastSeenAt: typeof raw.lastSeenAt === "number" ? raw.lastSeenAt : null,
  };
}

function readFile(file: string): PeerFile {
  const empty: PeerFile = { extras: {}, raw: new Map(), peers: [] };
  if (!existsSync(file)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const container = isRecord(parsed) ? parsed : {};
    const peersRaw = Array.isArray(parsed)
      ? parsed
      : Array.isArray(container.peers)
        ? container.peers
        : [];
    const extras: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(container)) {
      if (key === "peers" || key === "schemaVersion") continue;
      extras[key] = value;
    }
    const raw = new Map<string, Record<string, unknown>>();
    const peers: FabricPeer[] = [];
    for (const item of peersRaw) {
      try {
        const peer = validatePeer(item);
        peers.push(peer);
        if (isRecord(item)) raw.set(peer.nodeId, item);
      } catch {
        // 单条坏记录不能连累整份文件。
      }
    }
    return { extras, raw, peers };
  } catch {
    // 文件损坏：当作空配置，下次保存会重建。
    return empty;
  }
}

function writeFile(file: string, data: PeerFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const peers = data.peers.map((peer) => ({
    ...(data.raw.get(peer.nodeId) ?? {}),
    ...peer,
  }));
  const payload = { ...data.extras, schemaVersion: PEERS_SCHEMA, peers };
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(temp, file);
  if (process.platform !== "win32") {
    try {
      chmodSync(file, 0o600);
    } catch {
      // 权限收紧失败不影响正确性：文件里没有密钥。
    }
  }
}

/** 按最近配对时间倒序。 */
export function listPeers(agentDir: string): FabricPeer[] {
  return readFile(resolvePath(agentDir)).peers.slice().sort((a, b) => b.pairedAt - a.pairedAt);
}

export function getPeer(agentDir: string, nodeId: string): FabricPeer | null {
  const wanted = sanitizeNodeId(nodeId);
  return readFile(resolvePath(agentDir)).peers.find((peer) => peer.nodeId === wanted) ?? null;
}

export type SavePeerInput = Omit<FabricPeer, "createdAt" | "updatedAt" | "pairedAt" | "lastSeenAt"> &
  Partial<Pick<FabricPeer, "createdAt" | "updatedAt" | "pairedAt" | "lastSeenAt">>;

/** 幂等 upsert：同一个 nodeId 重复配对就是更新，不会长出第二条。 */
export function savePeer(agentDir: string, input: SavePeerInput): FabricPeer {
  const file = resolvePath(agentDir);
  const data = readFile(file);
  const now = Date.now();
  const existing = data.peers.find((peer) => peer.nodeId === input.nodeId);
  const merged = validatePeer({
    ...existing,
    ...input,
    createdAt: existing?.createdAt ?? input.createdAt ?? now,
    pairedAt: input.pairedAt ?? existing?.pairedAt ?? now,
    updatedAt: now,
    lastSeenAt: input.lastSeenAt ?? existing?.lastSeenAt ?? null,
  });
  if (existing) {
    data.peers = data.peers.map((peer) => (peer.nodeId === merged.nodeId ? merged : peer));
  } else {
    if (data.peers.length >= MAX_PEERS) {
      throw new PeerStoreError(
        `too many peers (max ${MAX_PEERS}); unpair one first`,
        "E_PEER_LIMIT",
      );
    }
    data.peers.push(merged);
  }
  writeFile(file, data);
  return merged;
}

/** 只用来看“这台机器上次什么时候在”，不改档位、不改名字。 */
export function touchPeer(agentDir: string, nodeId: string, at = Date.now()): FabricPeer | null {
  const peer = getPeer(agentDir, nodeId);
  if (!peer) return null;
  return savePeer(agentDir, { ...peer, lastSeenAt: at, grants: peer.grants });
}

export function deletePeer(agentDir: string, nodeId: string): boolean {
  const file = resolvePath(agentDir);
  const wanted = sanitizeNodeId(nodeId);
  const data = readFile(file);
  const next = data.peers.filter((peer) => peer.nodeId !== wanted);
  if (next.length === data.peers.length) return false;
  data.peers = next;
  data.raw.delete(wanted);
  writeFile(file, data);
  return true;
}
