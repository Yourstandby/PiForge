/**
 * 一键检索匹配：UDP 广播发现同局域网的已配对机器（跨网走 MagicDNS 主机名，不用这里）。
 *
 * 端口按节点名散列：base + fnv1a(node) % span，双方各自绑自己的探测口，
 * 探测包里带 ctx 和想要的节点名，答对的才回。
 */
import { createSocket, type Socket as UdpSocket } from "node:dgram";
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
