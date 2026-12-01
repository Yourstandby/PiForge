/**
 * @yourstandby/fabric 的公开入口。
 *
 * 这里只做「一个入口、一套导出」：外部（PiForge / CLI / MCP）都从本文件取类型与实现，
 * 不直接摸内部文件路径。内部模块之间的 import 仍用相对路径，方便后续继续拆分。
 */
export {
  FabricService,
  type FabricServiceOptions,
  type InboundPairRequest,
  type OutboundPairRequest,
  type PairResult,
} from "./fabric-service.ts";
export type { FabricRemoteRunner, SubmitInput } from "./dispatcher.ts";
export { FabricDispatcher } from "./dispatcher.ts";
export {
  createShellRunner,
  prepareWorkspace,
  buildCommand,
  quotePrompt,
  type ShellRunnerOptions,
  DEFAULT_TASK_TIMEOUT_MS,
} from "./daemon-runner.ts";
export { scanLan, broadcastAddresses, DISC_ANNOUNCE_PORT, type NearbyDevice } from "./discovery.ts";
export { main, parseArgs, callDaemon, controlSocketPath, DEFAULT_AGENT_DIR } from "./daemon.ts";
export { buildPeerRows, buildTaskRows, summarize } from "./fabric-view.ts";
export * from "../../../contract/domains/fabric.ts";
