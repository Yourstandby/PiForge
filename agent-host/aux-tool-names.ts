/** Tool names shared by the extensions, the desktop policy and the transcript. */
export const GENERATE_IMAGE_TOOL_NAME = "generate_image";
export const CLASSIFY_DECISION_TOOL_NAME = "classify_decision";
export const SPAWN_AGENT_TOOL_NAME = "spawn_agent";
/** 跨机派活（另一台已配对的 PiForge 干活）。 */
export const FABRIC_DISPATCH_TOOL_NAME = "dispatch_remote";
/** 跨机续跑（在同一个远端会话/工作区上接着干）。 */
export const FABRIC_CONTINUE_TOOL_NAME = "continue_remote";
/** 多 agent 共用的黑板（见 board-scope.ts：子会话折到父会话）。 */
export const BOARD_TOOL_NAME = "board";
/** 主 Agent 收编（停止/休眠）舰队 Agent：没有它就没人管得住常驻子 Agent。 */
export const HERDR_STOP_TOOL_NAME = "herdr_stop";
