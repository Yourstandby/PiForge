/**
 * piforge-fabric daemon（阶段 c）：把 Fabric 从 Electron 里剥出来，纯后台 + CLI。
 *
 *   npm run fabric -- up --name PC-A --repo D:\\work\\demo --exec "pi -p {prompt}"
 *   npm run fabric -- peers
 *   npm run fabric -- dispatch --to auto --prompt "..."
 *
 * 进程内分成两半：
 *   - FabricService（已有实现）：身份 / 配对 / UDP 发现 / TCP 传输 / 任务账本；
 *   - 控制面：一个本机命名管道（Windows）或 unix socket，逐行 JSON。
 *     放控制面而不是命令行直连 FabricService，是因为阶段 b 的 MCP server 要挂在同一层上，
 *     CLI 和 MCP 不能各自发明一套「怎么跟 daemon 说话」。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { createShellRunner, DEFAULT_TASK_TIMEOUT_MS } from "./daemon-runner.ts";
import { broadcastAddresses, DISC_ANNOUNCE_PORT, scanLan } from "./discovery.ts";
import { FabricService } from "./fabric-service.ts";
import { FABRIC_DEFAULT_PORT, FABRIC_PROTOCOL_VERSION, type FabricGrant } from "../../../contract/domains/fabric.ts";

export const DEFAULT_AGENT_DIR = path.join(homedir(), ".piforge");

interface Request {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

interface Reply {
  id?: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export function controlSocketPath(agentDir: string): string {
  if (process.platform === "win32") {
    const hash = createHash("sha256").update(path.resolve(agentDir)).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\piforge-fabric-${hash}`;
  }
  return path.join(path.resolve(agentDir), "fabric", "daemon.sock");
}

/* ---------------------------------------------------------------- 参数解析 */

export interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  positional: string[];
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = rest[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[body] = next;
      index += 1;
    } else {
      flags[body] = true;
    }
  }
  return { command, flags, positional };
}

function str(flags: ParsedArgs["flags"], key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function num(flags: ParsedArgs["flags"], key: string, fallback?: number): number | undefined {
  const value = str(flags, key);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/* ------------------------------------------------------------- 控制面服务 */

/**
 * 出站配对只有「对端点允许之后本机探一次」才能落成 peer 记录（与 /api/fabric 的做法一致）。
 * 不在 CLI 侧补这一步，用户会看到「对端点允许了，但我这边还是没有机器」。
 */
async function settlePairing(service: FabricService): Promise<void> {
  const pending = service.pendingRequests();
  if (pending.outbound.length > 0) {
    await service.resolveOutboundPairings().catch(() => undefined);
  }
}

async function tcpProbe(address: string, port: number, timeoutMs = 1_200): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = netConnect({ host: address, port });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * 一条命令回答「为什么扫不到 / 为什么派不出活」：
 * 本机身份与开关、网卡广播地址、SBF3 回包、已配对机器的 TCP 可达性，外加结论提示。
 * 这三类失败（开关关了 / 防火墙 / 不在同一广播域）在外部看起来都是「没机器」。
 */
async function diagnose(service: FabricService): Promise<Record<string, unknown>> {
  const snapshot = service.snapshot();
  const startedAt = Date.now();
  const devices = await scanLan({ timeoutMs: 1_200 }).catch(() => []);
  const peers = await Promise.all(
    (snapshot.peers ?? []).map(async (peer) => ({
      nodeId: peer.nodeId,
      name: peer.name,
      address: peer.address,
      port: peer.port ?? FABRIC_DEFAULT_PORT,
      reachable: await tcpProbe(peer.address, peer.port ?? FABRIC_DEFAULT_PORT),
    })),
  );
  const hints: string[] = [];
  if (!snapshot.discoverable) {
    hints.push("本机没开局域网发现：对端扫不到本机（已配对的点名探测不受影响，加 --discoverable 或 on 打开）。");
  }
  if (devices.length === 0) {
    hints.push(
      `局域网扫描（UDP ${DISC_ANNOUNCE_PORT}）没有回包：确认对端开了发现、同一网段、防火墙放行 UDP ${DISC_ANNOUNCE_PORT}。`,
    );
  }
  for (const peer of peers) {
    if (!peer.reachable) {
      hints.push(`已配对机器 ${peer.name}（${peer.address}:${peer.port}）TCP 不可达：对端 daemon 没在跑，或防火墙拦了 TCP。`);
    }
  }
  return {
    protocolVersion: FABRIC_PROTOCOL_VERSION,
    self: {
      nodeId: snapshot.nodeId,
      name: snapshot.displayName,
      port: snapshot.port,
      discoverable: snapshot.discoverable,
    },
    broadcast: broadcastAddresses(),
    scan: devices,
    peers,
    hints,
    ms: Date.now() - startedAt,
  };
}

function auditTail(agentDir: string, tail: number) {
  const file = path.join(agentDir, "fabric", "audit", "tasks.jsonl");
  if (!existsSync(file)) return { file, total: 0, entries: [] as unknown[] };
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
  const entries = lines.slice(-Math.max(1, tail)).flatMap((line) => {
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return [];
    }
  });
  return { file, total: lines.length, entries };
}

function makeHandlers(service: FabricService, state: { startedAt: number; agentDir: string }) {
  return {
    "fabric.snapshot": async () => {
      await settlePairing(service);
      return {
      ...service.snapshot(),
      pending: service.pendingRequests(),
      connections: service.connectionStates(),
      uptimeMs: Date.now() - state.startedAt,
      };
    },
    "fabric.scan": async (params: Record<string, unknown> | undefined) => ({
      devices: await service.nearby(params?.force !== false),
    }),
    "fabric.pair": async (params: Record<string, unknown> | undefined) => {
      const address = typeof params?.address === "string" ? params.address : "";
      const port = Number(params?.port ?? 7788);
      if (!address) throw Object.assign(new Error("address is required"), { code: "E_INVALID_PARAMS" });
      return service.requestPairing({
        address,
        port,
        ...(typeof params?.name === "string" ? { name: params.name } : {}),
      });
    },
    "fabric.pairNearby": async (params: Record<string, unknown> | undefined) => {
      const nodeId = typeof params?.nodeId === "string" ? params.nodeId : "";
      if (!nodeId) throw Object.assign(new Error("nodeId is required"), { code: "E_INVALID_PARAMS" });
      return service.requestPairNearby(nodeId, typeof params?.name === "string" ? params.name : undefined);
    },
    "fabric.allow": async (params: Record<string, unknown> | undefined) => {
      const nodeId = typeof params?.nodeId === "string" ? params.nodeId : "";
      if (!nodeId) throw Object.assign(new Error("nodeId is required"), { code: "E_INVALID_PARAMS" });
      const grants = (typeof params?.grants === "string" ? params.grants : "workspace-rw") as FabricGrant;
      return service.confirmPairRequest(nodeId, true, grants, typeof params?.name === "string" ? params.name : undefined);
    },
    "fabric.deny": async (params: Record<string, unknown> | undefined) => {
      const nodeId = typeof params?.nodeId === "string" ? params.nodeId : "";
      if (!nodeId) throw Object.assign(new Error("nodeId is required"), { code: "E_INVALID_PARAMS" });
      return service.confirmPairRequest(nodeId, false);
    },
    "fabric.unpair": async (params: Record<string, unknown> | undefined) => {
      const nodeId = typeof params?.nodeId === "string" ? params.nodeId : "";
      return { removed: service.unpair(nodeId) };
    },
    "fabric.dispatch": async (params: Record<string, unknown> | undefined) => {
      const prompt = typeof params?.prompt === "string" ? params.prompt.trim() : "";
      if (!prompt) throw Object.assign(new Error("prompt is required"), { code: "E_INVALID_PARAMS" });
      const deadlineClass =
        params?.deadlineClass === "quick" || params?.deadlineClass === "long" ? params.deadlineClass : "build";
      await settlePairing(service);
      return service.dispatch({
        prompt,
        estimatedMs: Number(params?.estimatedMs ?? 60_000),
        deadlineClass,
        ...(typeof params?.grant === "string" ? { grant: params.grant as FabricGrant } : {}),
        ...(typeof params?.workspaceHint === "string" ? { workspaceHint: params.workspaceHint } : {}),
        ...(typeof params?.pin === "string" ? { pin: params.pin } : {}),
        ...(typeof params?.to === "string" ? { pin: params.to } : {}),
      });
    },
    "fabric.status": async (params: Record<string, unknown> | undefined) => {
      // 先对账再报状态：任务完成是靠对端推送 + 本机对账两条路，推送可能没赶上
      // （连接断过 / 一次性拨号），不对账就会永远停在 accepted。
      await settlePairing(service);
      await service.reconcile().catch(() => undefined);
      const snapshot = service.snapshot();
      const taskId = typeof params?.taskId === "string" ? params.taskId : "";
      return taskId ? { task: snapshot.tasks.find((task) => task.taskId === taskId) ?? null } : { tasks: snapshot.tasks };
    },
    "fabric.diff": async (params: Record<string, unknown> | undefined) => {
      const taskId = typeof params?.taskId === "string" ? params.taskId : "";
      if (!taskId) throw Object.assign(new Error("taskId is required"), { code: "E_INVALID_PARAMS" });
      // 先对账（拿到 diffRef）再拉一次字节：patch 是对端产物，本机默认没有。
      await service.reconcile().catch(() => undefined);
      return service.fetchDiff(taskId);
    },
    "fabric.panic": async () => service.panic(),
    "fabric.audit": async (params: Record<string, unknown> | undefined) =>
      auditTail(state.agentDir, Number(params?.tail ?? 20)),
    "fabric.diagnose": async () => diagnose(service),
    "fabric.setDiscoverable": async (params: Record<string, unknown> | undefined) => ({
      discoverable: service.setDiscoverable(params?.enabled === true),
    }),
    "fabric.reconcile": async () => service.reconcile(),
    "fabric.sweep": async () => service.sweep(),
  } satisfies Record<string, (params?: Record<string, unknown>) => Promise<unknown>>;
}

async function handleLine(
  handlers: Record<string, (params?: Record<string, unknown>) => Promise<unknown>>,
  line: string,
): Promise<Reply> {
  let request: Request;
  try {
    request = JSON.parse(line) as Request;
  } catch {
    return { ok: false, error: { code: "E_BAD_JSON", message: "expected one JSON object per line" } };
  }
  const handler = handlers[request.method];
  if (!handler) {
    return { id: request.id, ok: false, error: { code: "E_METHOD", message: `unknown method: ${request.method}` } };
  }
  try {
    return { id: request.id, ok: true, result: await handler(request.params) };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "E_FABRIC";
    return { id: request.id, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } };
  }
}

export function serveControl(
  handlers: Record<string, (params?: Record<string, unknown>) => Promise<unknown>>,
  socketPath: string,
): Promise<Server> {
  return new Promise<Server>((resolve, reject) => {
    if (process.platform !== "win32" && existsSync(socketPath)) rmSync(socketPath, { force: true });
    const server = createServer((socket: Socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line) {
            void handleLine(handlers, line).then((reply) => {
              if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
            });
          }
          index = buffer.indexOf("\n");
        }
      });
      socket.on("error", () => undefined);
    });
    server.once("error", reject);
    server.listen(socketPath, () => resolve(server));
  });
}

/** CLI 侧：一条请求一次连接，够简单，也不必处理重连。 */
export function callDaemon(
  agentDir: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Reply> {
  const socketPath = controlSocketPath(agentDir);
  return new Promise<Reply>((resolve, reject) => {
    const socket = netConnect(socketPath);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.once("error", (error) => reject(error));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, index)) as Reply);
      } catch (error) {
        reject(error);
      }
    });
  });
}

/* ------------------------------------------------------------------ 启动 */

async function runUp(flags: ParsedArgs["flags"]): Promise<void> {
  const agentDir = path.resolve(str(flags, "agent-dir") ?? DEFAULT_AGENT_DIR);
  const name = str(flags, "name") ?? path.basename(homedir());
  const repo = str(flags, "repo") ? path.resolve(str(flags, "repo")!) : null;
  const exec = str(flags, "exec");
  if (!exec) {
    console.error("需要 --exec，例如：--exec \"pi -p {prompt}\"（这是被派方执行任务用的命令行）");
    process.exit(2);
  }
  const log = (message: string) => console.log(`[${new Date().toISOString()}] ${message}`);
  const service = new FabricService({
    agentDir,
    port: num(flags, "port", 7788),
    appVersion: str(flags, "app-version") ?? "0.0.0-fabric-only",
    labels: str(flags, "labels") ? () => str(flags, "labels")!.split(",").map((item) => item.trim()) : undefined,
    runner: createShellRunner({
      exec,
      repo,
      agentDir,
      timeoutMs: num(flags, "timeout", DEFAULT_TASK_TIMEOUT_MS),
      auditPath: path.join(agentDir, "fabric", "audit", "tasks.jsonl"),
      log,
    }),
    log,
  });
  const started = await service.start();
  // 默认不广播：能被局域网扫到必须是显式意图（--discoverable）。
  service.setDiscoverable(flags.discoverable === true);
  const handlers = makeHandlers(service, { startedAt: Date.now(), agentDir });
  const socketPath = controlSocketPath(agentDir);
  const server = await serveControl(handlers, socketPath);
  console.log(
    JSON.stringify({
      ok: true,
      nodeId: service.nodeId,
      name: service.displayName(),
      port: started.port,
      discPort: started.discPort,
      discoverable: service.isDiscoverable(),
      repo,
      control: socketPath,
      agentDir,
    }),
  );
  const shutdown = async (signal: string) => {
    log(`收到 ${signal}，正在停止`);
    server.close();
    await service.stop().catch(() => undefined);
    if (process.platform !== "win32") rmSync(socketPath, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

/* ------------------------------------------------------------------- CLI */

const HELP = `piforge-fabric — 跨机派活（阶段 c，无宿主依赖）

  up            起 daemon：--name <名> --repo <仓库> --exec "pi -p {prompt}"
                [--port 7788] [--discoverable] [--labels gpu,build] [--agent-dir <目录>] [--timeout <ms>]
  peers         本机 + 已配对机器的在线状态
  scan          扫一圈局域网（需要对方开了 --discoverable）
  pair          --address <ip> [--port 7788] [--name <名>]  向对端发起配对，打印 SAS
  requests      看有无待确认的配对请求
  allow         <nodeId> [--grants workspace-rw+bash]       允许入站配对
  deny          <nodeId>                                    拒绝入站配对
  dispatch      --to <nodeId|auto> --prompt <文本> [--deadline quick|build|long] [--est <ms>]
  status        [taskId]                                    任务列表或单条详情
  diff          <taskId>                                    看对端回传的 patch
  on | off      开关「允许局域网发现」（应答 SBF3）
  diagnose      为什么扫不到 / 派不出活：网卡广播、SBF3 回包、peer TCP 可达性
  audit         [--tail 20] 远程任务的执行审计（每条任务一行 jsonl）
  panic         急停：停发现、断全部连接、把每台机器档位降回 read-only
`;

export async function main(argv: readonly string[]): Promise<void> {
  const { command, flags, positional } = parseArgs(argv);
  const agentDir = path.resolve(str(flags, "agent-dir") ?? DEFAULT_AGENT_DIR);
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const reply = await callDaemon(agentDir, method, params);
    return reply;
  };
  const print = (reply: Reply) => {
    if (!reply.ok) {
      console.error(JSON.stringify(reply.error ?? { code: "E_UNKNOWN" }));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(reply.result, null, 2));
  };

  switch (command) {
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    case "up":
      await runUp(flags);
      return;
    case "peers":
      print(await call("fabric.snapshot"));
      return;
    case "scan":
      print(await call("fabric.scan", { force: true }));
      return;
    case "pair":
      print(
        await call("fabric.pair", {
          address: str(flags, "address") ?? "",
          port: num(flags, "port", 7788),
          ...(str(flags, "name") ? { name: str(flags, "name") } : {}),
        }),
      );
      return;
    case "requests":
      print(await call("fabric.snapshot"));
      return;
    case "allow":
      print(
        await call("fabric.allow", {
          nodeId: positional[0] ?? "",
          ...(str(flags, "grants") ? { grants: str(flags, "grants") } : {}),
        }),
      );
      return;
    case "deny":
      print(await call("fabric.deny", { nodeId: positional[0] ?? "" }));
      return;
    case "dispatch":
      print(
        await call("fabric.dispatch", {
          to: str(flags, "to") ?? "auto",
          prompt: str(flags, "prompt") ?? "",
          ...(str(flags, "deadline") ? { deadlineClass: str(flags, "deadline") } : {}),
          ...(num(flags, "est") !== undefined ? { estimatedMs: num(flags, "est") } : {}),
        }),
      );
      return;
    case "status":
      print(await call("fabric.status", positional[0] ? { taskId: positional[0] } : {}));
      return;
    case "diff":
      print(await call("fabric.diff", { taskId: positional[0] ?? "" }));
      return;
    case "diagnose":
      print(await call("fabric.diagnose"));
      return;
    case "audit":
      print(await call("fabric.audit", { tail: num(flags, "tail", 20) }));
      return;
    case "panic":
      print(await call("fabric.panic"));
      return;
    case "on":
      print(await call("fabric.setDiscoverable", { enabled: true }));
      return;
    case "off":
      print(await call("fabric.setDiscoverable", { enabled: false }));
      return;
    default:
      console.error(`未知命令: ${command}\n\n${HELP}`);
      process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("daemon.ts")) {
  void main(process.argv.slice(2));
}
