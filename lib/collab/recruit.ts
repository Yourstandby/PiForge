/**
 * 招募名额的统计口径。
 *
 * 只算「真实的、本会话的、还在跑的 subagent」：
 *   - 默认席位（Coder/UI/QA/Ops）是空位，placeholder；
 *   - fleet 属于别的执行面（跨会话常驻），不该占本会话的招募名额。
 *
 * 上一版 RecruitBar 自己写 `agents.filter(seat !== "parent" && !placeholder)`，
 * 但席位卡当时漏了 placeholder 标记，于是 4 张空卡被算成「4 个在跑的 sub Agent」，
 * 招募按钮永久显示「超阈值」—— 用户一次都没派过却被告知名额用完。
 */
import type { CollabAgent } from "./model.ts";

/** 真正被派出去的（不是占位卡、不是 fleet）。 */
export function realSubagents(agents: readonly CollabAgent[]): CollabAgent[] {
  return agents.filter((agent) => agent.seat === "subagent" && !agent.placeholder);
}

/** 其中还在跑的：只有这些占招募名额。 */
export function activeSubagents(agents: readonly CollabAgent[]): CollabAgent[] {
  return realSubagents(agents).filter((agent) => agent.state === "active");
}
