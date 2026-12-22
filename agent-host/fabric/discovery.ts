/**
 * 一键检索匹配：UDP 广播发现同局域网的已配对机器（跨网走 MagicDNS 主机名，不用这里）。
 *
 * 端口按节点名散列：base + fnv1a(node) % span，双方各自绑自己的探测口，
 * 探测包里带 ctx 和想要的节点名，答对的才回。
 */
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { lookup } from "node:dns";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { FABRIC_CTX_MAX_CHARS } from "../../contract/domains/fabric.ts";

export const DISC_PORT_BASE = 7_800;
export const DISC_SPAN = 100;
export const DISC_TIMEOUT_MS = 1_200;
const MAX_PACKET_BYTES = 512;

export function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function discoveryPort(nodeName: string, base = DISC_PORT_BASE, span = DISC_SPAN): number {
  return base + (fnv1a(nodeName) % Math.max(1, span));
}

export function sanitizeCtx(ctx: string): string {
  return ctx.trim().slice(0, FABRIC_CTX_MAX_CHARS);
}

export interface ResponderOptions {
  nodeName: string;
  tcpPort: number;
  ctx: string;
  base?: number;
  span?: number;
  log?: (message: string) => void;
}

export interface DiscoveryResponder {
  port: number;
  close(): Promise<void>;
}

/** 应答线程：收到 SBF1|<ctx>|<wantNode> 且 want == 本节点名时回 SBF2|<node>|<port>。 */
export async function startResponder(options: ResponderOptions): Promise<DiscoveryResponder> {
  const port = discoveryPort(options.nodeName, options.base, options.span);
  const ctx = sanitizeCtx(options.ctx);
  const socket: UdpSocket = createSocket({ type: "udp4", reuseAddr: true });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, "0.0.0.0", () => {
      socket.removeListener("error", reject);
      resolve();
    });
  });
  socket.on("message", (packet, from) => {
    if (packet.length > MAX_PACKET_BYTES) return;
    const text = packet.toString("utf8");
    const parts = text.split("|");
    if (parts.length !== 3 || parts[0] !== "SBF1") return;
    if (parts[1] !== ctx) return;
    if (parts[2] !== options.nodeName) return;
    const reply = `SBF2|${options.nodeName}|${options.tcpPort}`;
    socket.send(Buffer.from(reply, "utf8"), from.port, from.address, () => {
      options.log?.(`disc answered ${from.address} -> ${reply}`);
    });
  });
  socket.on("error", (error) => options.log?.(`disc socket error: ${error.message}`));
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        try {
          socket.close(() => resolve());
        } catch {
          resolve();
        }
      }),
  };
}

export interface DiscoverOptions {
  wantNode: string;
  ctx: string;
  base?: number;
  span?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * 广播探测想要的节点，返回 "host:port"。
 *
 * 同时打 127.0.0.1 和广播地址：同机双实例、局域网两种情况一条路径覆盖。
 */
export async function discoverPeer(options: DiscoverOptions): Promise<string | null> {
  const port = discoveryPort(options.wantNode, options.base, options.span);
  const ctx = sanitizeCtx(options.ctx);
  const socket = createSocket({ type: "udp4" });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "0.0.0.0", () => {
      socket.removeListener("error", reject);
      resolve();
    });
  });
  const probe = Buffer.from(`SBF1|${ctx}|${options.wantNode}`, "utf8");
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // 已关闭
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), options.timeoutMs ?? DISC_TIMEOUT_MS);
    timer.unref?.();
    socket.on("message", (packet, from) => {
      if (packet.length > MAX_PACKET_BYTES) return;
      const parts = packet.toString("utf8").split("|");
      if (parts.length !== 3 || parts[0] !== "SBF2") return;
      if (parts[1] !== options.wantNode) return;
      const tcpPort = Number.parseInt(parts[2], 10);
      if (!Number.isInteger(tcpPort) || tcpPort < 1 || tcpPort > 65535) return;
      options.log?.(`disc discovered ${parts[1]} at ${from.address}:${tcpPort}`);
      finish(`${from.address}:${tcpPort}`);
    });
    socket.send(probe, port, "127.0.0.1", () => {});
    socket.send(probe, port, "255.255.255.255", () => {});
  });
}

/* ------------------------------------------------------------------ *
 * 匿名广播（SBF3 / SBF4）：让对方在「零输入」的情况下看得见本机。
 *
 * 与上面的 SBF1/SBF2 是两条独立通道，互不影响：
 *   SBF1/SBF2 = 按节点名点名（跨网、已知目标、已配对场景）
 *   SBF3/SBF4 = 谁在问都答（同局域网发现，不需要预先知道对方是谁）
 *
 * 回包只带 nodeId / 端口 / 版本：头像由 nodeId 在本地派生，不额外暴露信息。
 * ------------------------------------------------------------------ */

export const DISC_ANNOUNCE_PORT = 7_799;
const ANNOUNCE_PROBE = "SBF3";
const ANNOUNCE_REPLY = "SBF4";
/** 一轮扫两次：WiFi 上 UDP 丢包是常态，只发一次会漏机器。 */
export const SCAN_RESEND_MS = 400;

export interface NearbyDevice {
  nodeId: string;
  shortId: string;
  tcpPort: number;
  appVersion: string;
  address: string;
}

export interface AnnouncerOptions {
  nodeId: string;
  tcpPort: number;
  appVersion?: string;
  /** 关掉后不再应答扫描；已配对的点名探测（SBF1）不受影响。 */
  enabled?: () => boolean;
  port?: number;
  log?: (message: string) => void;
}

export interface Announcer {
  port: number;
  close(): Promise<void>;
}

function sanitizeVersion(raw: string | undefined): string {
  return (raw ?? "").replace(/[|\s]/g, "").slice(0, 24);
}

function closeQuietly(socket: UdpSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      socket.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/** 应答线程：收到 SBF3 就回 SBF4（除非用户关掉了「允许局域网发现」）。 */
export async function startAnnouncer(options: AnnouncerOptions): Promise<Announcer> {
  let port = options.port ?? DISC_ANNOUNCE_PORT;
  const version = sanitizeVersion(options.appVersion);
  const socket: UdpSocket = createSocket({ type: "udp4", reuseAddr: true });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, "0.0.0.0", () => {
      socket.removeListener("error", reject);
      resolve();
    });
  });
  // port 传 0 时内核会分配临时端口：回给调用方的必须是真实端口，否则没人扫得到。
  const bound = socket.address();
  if (bound && typeof bound === "object") port = bound.port;
  socket.on("message", (packet, from) => {
    if (packet.length > MAX_PACKET_BYTES) return;
    const parts = packet.toString("utf8").split("|");
    if (parts.length !== 2 || parts[0] !== ANNOUNCE_PROBE) return;
    if (options.enabled && !options.enabled()) return;
    const reply = `${ANNOUNCE_REPLY}|${options.nodeId}|${options.tcpPort}|${version}`;
    socket.send(Buffer.from(reply, "utf8"), from.port, from.address, (error) => {
      if (error) options.log?.(`fabric announce reply failed: ${error.message}`);
    });
  });
  socket.on("error", (error) => options.log?.(`fabric announce socket error: ${error.message}`));
  return {
    port,
    close: () => closeQuietly(socket),
  };
}

/**
 * 广播地址列表：必须按网卡算，只打 255.255.255.255 在多网卡/VPN 机器上会漏。
 * 以 127.0.0.1 兜底，同机双实例也能互相发现。
 */
export function broadcastAddresses(): string[] {
  const targets = new Set<string>(["255.255.255.255", "127.0.0.1"]);
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      targets.add(broadcastOf(info.address, info.netmask));
    }
  }
  return [...targets];
}

function broadcastOf(address: string, netmask: string | undefined): string {
  const ip = address.split(".").map((part) => Number.parseInt(part, 10));
  const mask = (netmask ?? "255.255.255.255").split(".").map((part) => Number.parseInt(part, 10));
  if (ip.length !== 4 || mask.length !== 4 || mask.some((part) => !Number.isInteger(part))) {
    return "255.255.255.255";
  }
  return ip.map((part, index) => (part | (~(mask[index] ?? 255) & 255)) & 255).join(".");
}

export interface ScanLanOptions {
  timeoutMs?: number;
  port?: number;
  /** 跨子网兜底：广播到不了的地方直接单播点名，元素形如 `host` 或 `host:port`。 */
  unicastTargets?: string[];
  log?: (message: string) => void;
}

export const MAX_DISCOVERY_TARGETS = 16;
const MAX_TARGET_CHARS = 255;

/** 目标清单清洗：只留 host / host:port 形态，去重、限量。UI、配置、对端地址都走这一个入口。 */
export function sanitizeDiscoveryTargets(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,;]+/) : [];
  const out: string[] = [];
  for (const item of list) {
    const target = typeof item === "string" ? item.trim() : "";
    if (!target || target.length > MAX_TARGET_CHARS) continue;
    if (!/^[A-Za-z0-9._:-]+$/.test(target)) continue;
    if (out.includes(target)) continue;
    out.push(target);
    if (out.length >= MAX_DISCOVERY_TARGETS) break;
  }
  return out;
}

/** `host:port` 拆两半；只给 host 时用广播用的应答口（默认 7799）。 */
export function splitDiscoveryTarget(raw: string, fallbackPort: number): { host: string; port: number } | null {
  const target = raw.trim();
  if (!target) return null;
  const index = target.lastIndexOf(":");
  if (index > 0 && target.indexOf(":") === index) {
    const port = Number.parseInt(target.slice(index + 1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: target.slice(0, index), port };
  }
  return { host: target, port: fallbackPort };
}

/** 扫一圈：只返回回话的设备，重复 nodeId 去重（同一台机器可能从两块网卡回来）。 */
export async function scanLan(options: ScanLanOptions = {}): Promise<NearbyDevice[]> {
  const port = options.port ?? DISC_ANNOUNCE_PORT;
  const socket: UdpSocket = createSocket({ type: "udp4", reuseAddr: true });
  const found = new Map<string, NearbyDevice>();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, () => {
      socket.removeListener("error", reject);
      resolve();
    });
  });
  // setBroadcast 必须在 bind 之后：Windows 上 bind 之前调用抛 EBADF，
  // 之前「try 包住、静默吞异常」的写法让广播一直没开，跨机发现只剩 loopback。
  let broadcast = false;
  try {
    socket.setBroadcast(true);
    broadcast = true;
  } catch (error) {
    options.log?.(
      `fabric scan broadcast unavailable (${error instanceof Error ? error.message : String(error)}), unicast only`,
    );
  }
  let closed = false;
  socket.on("message", (packet, from) => {
    if (packet.length > MAX_PACKET_BYTES) return;
    const parts = packet.toString("utf8").split("|");
    if (parts.length < 3 || parts[0] !== ANNOUNCE_REPLY) return;
    const nodeId = parts[1] ?? "";
    if (!/^[0-9a-f]{8,64}$/i.test(nodeId)) return;
    const tcpPort = Number.parseInt(parts[2] ?? "", 10);
    if (!Number.isInteger(tcpPort) || tcpPort < 1 || tcpPort > 65535) return;
    found.set(nodeId, {
      nodeId,
      shortId: nodeId.slice(0, 4),
      tcpPort,
      appVersion: parts[3] ?? "",
      address: from.address,
    });
  });
  socket.on("error", (error) => options.log?.(`fabric scan socket error: ${error.message}`));
  const targets = broadcastAddresses();
  const probe = Buffer.from(`${ANNOUNCE_PROBE}|${Date.now().toString(36)}`, "utf8");
  const sendAll = () => {
    for (const target of targets) {
      // 广播没开时只留 loopback：往广播地址发包只会拿到一堆 EACCES 噪音。
      if (!broadcast && target !== "127.0.0.1") continue;
      socket.send(probe, port, target, (error) => {
        if (error) options.log?.(`fabric scan send to ${target} failed: ${error.message}`);
      });
    }
    // 跨子网：路由器不转发广播，只能按地址单播点名。主机名走系统 DNS（MagicDNS 也在这条路）。
    for (const raw of sanitizeDiscoveryTargets(options.unicastTargets)) {
      const parsed = splitDiscoveryTarget(raw, port);
      if (!parsed) {
        options.log?.(`fabric scan target ${raw} ignored: bad format`);
        continue;
      }
      const send = (address: string) => {
        if (closed) return;
        socket.send(probe, parsed.port, address, (sendError) => {
          if (sendError) options.log?.(`fabric scan unicast ${raw} failed: ${sendError.message}`);
        });
      };
      // IP 字面量不走 DNS：getaddrinfo 占 libuv 线程池，CI 上并发满载时能被拖过
      // 整个探测窗口（单播目标扫不到 → 假失败）。主机名才需要 lookup。
      if (isIP(parsed.host)) {
        send(parsed.host);
        continue;
      }
      lookup(parsed.host, (error, address) => {
        if (error || !address) {
          options.log?.(`fabric scan target ${raw} unresolved: ${error?.message ?? "no address"}`);
          return;
        }
        send(address);
      });
    }
  };
  sendAll();
  await new Promise<void>((resolve) => {
    const resend = setTimeout(sendAll, SCAN_RESEND_MS);
    const end = setTimeout(resolve, options.timeoutMs ?? DISC_TIMEOUT_MS);
    resend.unref?.();
    end.unref?.();
  });
  closed = true;
  await closeQuietly(socket);
  return [...found.values()];
}
