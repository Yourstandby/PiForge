import type { SubagentThoughtView, SubagentToolCallView } from "./subagents.ts";

/**
 * 主 Agent 的实时活动（Host 采集，随 agents 主题推送）。
 *
 * 存在的理由：主 Agent 不在 subagents 名单里，面板只能从黑板读取「它说过什么」，
 * 于是它一边跑工具、右栏 Director 一边挂着 Idle，两栏像两套系统。这里只报
 * 「正在干什么」——工具行与思考行，不复制正文（正文已经在黑板镜像里）。
 */
export interface SessionActivityView {
  sessionId: string;
  /** working = 有工具在跑；thinking = 在等模型出 token；idle = 这一轮结束了。 */
  status: "working" | "thinking" | "idle";
  updatedAt: number;
  /** 最近 N 条工具调用（有界）：面板画进度与终端块用。 */
  toolCalls: SubagentToolCallView[];
  /** 最近 N 段思考：左栏的思考卡与右栏 "Thinking" 都靠它。 */
  thoughts: SubagentThoughtView[];
}
