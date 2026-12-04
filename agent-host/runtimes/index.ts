/**
 * 底座注册表：pi 永远可用（它就是进程内的 SDK），rpi 要看二进制在不在。
 *
 * 这里**不切换行为**：真正把会话交给 rpi 的那一步要等 rpc-manager 接上接口层，
 * 当前版本只负责「选谁」与「谁可选」。宁可先交付一个诚实的注册表，也不要
 * 半接的运行时让会话在某些路径上悄悄走错底座。
 */
import {
  AGENT_RUNTIME_IDS,
  runtimeFeatures,
  type AgentRuntimeId,
  type AgentRuntimeStatus,
} from "../../lib/agent-runtimes.ts";
import { probeRpiRuntime, type ProbeRpiOptions } from "./availability.ts";
import { createPiRuntimeHost } from "./pi-runtime.ts";
import { createBridgeRpiRuntimeHost, createDirectRpiRuntimeHost } from "./rpi-runtime.ts";

export { RpiClient, RpiClientError } from "./rpi-client.ts";
export {
  RpiRuntimeHost,
  createRpiRuntimeHost,
  createDirectRpiRuntimeHost,
  createBridgeRpiRuntimeHost,
  createDirectTransport,
  createBridgeTransport,
  readSessionIdFromState,
} from "./rpi-runtime.ts";
export { RpiBridgeClient, RpiBridgeError } from "./rpi-bridge-client.ts";
export { PiRuntimeHost, createPiRuntimeHost } from "./pi-runtime.ts";
export * from "./agent-runtime.ts";
export * from "./rpi-protocol.ts";

/**
 * 按 id 造底座。pi 需要调用方注入会话工厂（它没有独立进程），
 * rpi 需要二进制路径 —— 两边都没有"零参数就能用"的形态，就显式要。
 */
export interface AgentRuntimeFactoryOptions {
  piCreateSession?: (sessionId?: string) => Promise<{ session: { sessionId?: string; [key: string]: unknown }; realSessionId?: string }>;
  rpiBinaryPath?: string | null;
  /** rust-bridge 可执行文件；给了就走边件（背压/帧上限/事件落盘）。 */
  rpiBridgePath?: string | null;
  /** 边件的事件落盘路径（JSONL）。 */
  rpiJournalPath?: string | null;
  /** 注入给 rpi 子进程的环境变量（配置桥见 rpi-credentials.ts）。 */
  rpiEnv?: NodeJS.ProcessEnv;
  /** rpi 的会话落盘目录；不给会写进 <cwd>/.rpi/sessions。 */
  rpiSessionDir?: string | null;
  /** 固定会话 id + 已落盘的会话文件：重新打开同一场 rpi 对话时接回去。 */
  rpiSessionId?: string | null;
  rpiResumePath?: string | null;
  cwd: string;
}

export function createAgentRuntimeHost(
  id: AgentRuntimeId,
  options: AgentRuntimeFactoryOptions,
): import("./agent-runtime.ts").AgentRuntimeHost {
  if (id === "pi") {
    if (!options.piCreateSession) throw new Error("pi 底座需要 piCreateSession 工厂");
    return createPiRuntimeHost({ createSession: options.piCreateSession });
  }
  if (!options.rpiBinaryPath) throw new Error("rpi 底座需要二进制路径（先跑 probeRpiRuntime）");
  // 给了边件就走边件（打包后的默认路径），否则直连 rpi。
  if (options.rpiBridgePath) {
    return createBridgeRpiRuntimeHost({
      bridgePath: options.rpiBridgePath,
      rpiPath: options.rpiBinaryPath,
      cwd: options.cwd,
      journalPath: options.rpiJournalPath ?? null,
      env: options.rpiEnv,
      sessionDir: options.rpiSessionDir ?? null,
    });
  }
  return createDirectRpiRuntimeHost({
    binaryPath: options.rpiBinaryPath,
    cwd: options.cwd,
    env: options.rpiEnv,
    sessionDir: options.rpiSessionDir ?? null,
    sessionId: options.rpiSessionId ?? null,
    resumePath: options.rpiResumePath ?? null,
  });
}

/** 已在纯数据层定义（rpc-manager 也用它，不必拖上进程模块），这里只转出。 */
export { resolveAgentRuntimeId } from "../../lib/agent-runtimes.ts";

/** pi 走进程内 SDK，没有独立二进制，版本跟随桌面自身（/api/settings 里有）。 */
export function piRuntimeStatus(): AgentRuntimeStatus {
  return {
    id: "pi",
    available: true,
    version: null,
    binaryPath: null,
    features: [...runtimeFeatures("pi")],
  };
}

export interface ListRuntimesOptions extends ProbeRpiOptions {
  /** 已选中的底座，回传给 UI 便于标注；不影响可用性判定。 */
  selected?: AgentRuntimeId;
}

export async function listAgentRuntimeStatuses(
  options: ListRuntimesOptions = {},
): Promise<AgentRuntimeStatus[]> {
  const rpi = await probeRpiRuntime(options);
  // 顺序固定成 AGENT_RUNTIME_IDS，UI 不用再排一遍。
  return AGENT_RUNTIME_IDS.map((id) => (id === "pi" ? piRuntimeStatus() : rpi));
}
