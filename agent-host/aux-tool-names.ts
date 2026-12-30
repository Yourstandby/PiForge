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
/** 自动 loop 的入口与配套工具（见 desktop-loop-extension.ts）。 */
export const PLAN_CREATE_TOOL_NAME = "plan_create";
export const LOOP_RUN_TOOL_NAME = "loop_run";
export const LOOP_APPROVE_TOOL_NAME = "loop_approve";
export const LOOP_REJECT_TOOL_NAME = "loop_reject";
export const ITERATION_START_TOOL_NAME = "iteration_start";
export const LOOP_NEXT_TOOL_NAME = "loop_next";
/** 注册即进候选声明集合：提示词会点名 loop_run，漏了模型就永远调不到（见 desktop-runtime-tools.ts）。 */
export const LOOP_TOOL_NAMES: readonly string[] = [
  PLAN_CREATE_TOOL_NAME,
  LOOP_RUN_TOOL_NAME,
  LOOP_APPROVE_TOOL_NAME,
  LOOP_REJECT_TOOL_NAME,
  ITERATION_START_TOOL_NAME,
  LOOP_NEXT_TOOL_NAME,
];
