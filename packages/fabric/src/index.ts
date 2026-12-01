/**
 * @piforge/fabric 的公开入口。
 *
 * 阶段 b 过渡期：实现仍在 `agent-host/fabric/`，这里只建立「一个入口、一套导出」，
 * 真正的 `git mv` 搬到本目录放在下一步做——那样一次只改一类东西：
 * 这一轮验证「包边界 + 导出面 + CLI 能装能跑」，下一轮才动 30+ 处 import。
 */
export {
  FabricService,
  type FabricServiceOptions,
  type InboundPairRequest,
  type OutboundPairRequest,
  type PairResult,
} from "../../../agent-host/fabric/fabric-service.ts";
export type { FabricRemoteRunner, SubmitInput } from "../../../agent-host/fabric/dispatcher.ts";
export { FabricDispatcher } from "../../../agent-host/fabric/dispatcher.ts";
export {
  createShellRunner,
  prepareWorkspace,
  buildCommand,
  quotePrompt,
  type ShellRunnerOptions,
  DEFAULT_TASK_TIMEOUT_MS,
} from "../../../agent-host/fabric/daemon-runner.ts";
export {
  scanLan,
  broadcastAddresses,
  DISC_ANNOUNCE_PORT,
  type NearbyDevice,
} from "../../../agent-host/fabric/discovery.ts";
export * from "../../../contract/domains/fabric.ts";
