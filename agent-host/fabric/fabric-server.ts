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
  /** 连接建立/关闭时通知上层（用于维护「在线机器」列表与负载）。 */
  onLink?: (link: FabricLink) => void;
  onLinkClosed?: (nodeId: string) => void;
}

export interface FabricListener {
  port: number;
  host: string;
  close(): Promise<void>;
  peers(): string[];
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
      onCall: options.onCall,
      appVersion: options.appVersion,
      log: options.log,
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const link of links.values()) link.close();
        links.clear();
        server.close(() => resolve());
      }),
  };
}
