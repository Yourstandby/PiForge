/**
 * Fabric TCP 监听：把「另一台机器」当作一个新的字节流来源，协议不变。
 *
 * 只监听显式传入的 host（默认 0.0.0.0，跨机必需）；未配对的 nodeId 一律在握手阶段拒绝，
 * 不会走到任何方法分发。
 */
import { createServer, type Server } from "node:net";
import { FABRIC_DEFAULT_PORT } from "../../contract/domains/fabric.ts";
import {
  acceptFabricLink,
  type FabricCaller,
  type FabricLink,
  type PairRequestInfo,
} from "./transport.ts";
import type { FabricIdentity } from "./pairing.ts";

export interface FabricListenerOptions {
  identity: FabricIdentity;
  isPaired: (nodeId: string) => boolean;
  onCall: (method: string, params: Record<string, unknown>, caller: FabricCaller) => Promise<unknown>;
  host?: string;
  port?: number;
  appVersion?: string;
  log?: (message: string) => void;
  /** 未配对对端的配对请求入口；给了它才允许受限会话（只收 pair.request）。 */
  onPairRequest?: (info: PairRequestInfo) => Promise<unknown>;
  /** 受限会话上额外放行的方法（目前只有 peer.status）。 */
  onRestrictedCall?: (
    method: string,
    params: Record<string, unknown>,
    caller: FabricCaller,
  ) => Promise<unknown>;
  /** 连接建立/关闭时通知上层（用于维护「在线机器」列表与负载）。 */
  onLink?: (link: FabricLink) => void;
  onLinkClosed?: (nodeId: string) => void;
  /** false = 不提供逐帧加密（只给兼容性测试用）。 */
  crypto?: boolean;
}

export interface FabricListener {
  port: number;
  host: string;
  close(): Promise<void>;
  peers(): string[];
  /** 把事件推给某台机器的入站连接；没连上就返回 false（调用方按「等对账」处理）。 */
  publish(nodeId: string, frame: Record<string, unknown>): boolean;
}

export async function startFabricListener(options: FabricListenerOptions): Promise<FabricListener> {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? FABRIC_DEFAULT_PORT;
  const links = new Map<string, FabricLink>();
  const server: Server = createServer((socket) => {
    socket.setNoDelay(true);
    void acceptFabricLink({
      socket,
      identity: options.identity,
      isPaired: options.isPaired,
      onPairRequest: options.onPairRequest,
      onRestrictedCall: options.onRestrictedCall,
      onCall: options.onCall,
      appVersion: options.appVersion,
      log: options.log,
      crypto: options.crypto,
    
    })
      .then((link) => {
        links.set(link.nodeId, link);
        options.onLink?.(link);
        options.log?.(`fabric inbound link up: ${link.nodeId} (${link.features.join(",")})`);
      })
      .catch((error: unknown) => {
        options.log?.(
          `fabric inbound handshake rejected: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return {
    port: actualPort,
    host,
    peers: () => [...links.keys()],
    publish(nodeId, frame) {
      const link = links.get(nodeId);
      if (!link || !link.connected) return false;
      // 帧类型与事件类型必须分两层：展开会把 type 覆盖成 task_done，接收端就不再认它是事件。
      link.send({ type: "event", event: frame });
      return true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const link of links.values()) link.close();
        links.clear();
        server.close(() => resolve());
      }),
  };
}
