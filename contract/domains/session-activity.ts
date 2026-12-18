import type { SubagentThoughtView, SubagentToolCallView } from "./subagents.ts";

/**
 * 主 Agent 的实时活动（Host 采集，随 agents 主题推送）。
 *
 * 存在的理由：主 Agent 不在 subagents 名单里，面板只能从黑板读取「它说过什么」，
 * 于是它一边跑工具、右栏 Director 一边挂着 Idle，两栏像两套系统。这里只报
 * 「正在干什么」——工具行与思考行，不复制正文（正文已经在黑板镜像里）。
 */
/**
 * 整场用量（按会话日志算，Host 侧见 agent-host/session-usage.ts）。
 *
 * 与 SessionActivityView 的区别：那是「正在干什么」的内存快照（有界、随进程消失），
 * 这是「这场一共花了多少」的账 —— 从日志派生，收尾后冻结，重启后仍在。
 */
/** 逐轮用量：面板据段时间窗与它对交，给历史消息补出「这一轮花了多少」。 */
export interface SessionUsageRoundView {
  at: number;
  tokens: number;
  costUsd: number;
  /** CNY 桶（usage.cost.currency=CNY），老 Host 不推，缺省 0。 */
  costCny?: number;
  toolCalls: number;
}

export interface SessionUsageView {
  sessionId: string;
  /** 有 usage 的 assistant 轮数。 */
  turns: number;
  tokens: number;
  costUsd: number;
  /** CNY 桶（usage.cost.currency=CNY），老 Host 不推，缺省 0。 */
  costCny?: number;
  /** 分项合计（与成本同口径）；老 Host 不推。 */
  tokensBreakdown?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning?: number;
  };
  /** 工具调用次数（与 token 同一份日志口径，零用量会话里也有值）。 */
  toolCalls: number;
  /** true = 这场已收尾，数字不再变动。 */
  sealed: boolean;
  sealedAt: number;
  /** 逐轮用量（有界、按时间升序）；老 Host 不推，缺省为空数组。 */
  rounds: SessionUsageRoundView[];
}

export interface SessionActivityView {
  sessionId: string;
  /** working = 有工具在跑；thinking = 在等模型出 token；idle = 这一轮结束了。 */
  status: "working" | "thinking" | "idle";
  updatedAt: number;
  /** 最近 N 条工具调用（有界）：面板画进度与终端块用。 */
  toolCalls: SubagentToolCallView[];
  /** 最近 N 段思考：左栏的思考卡与右栏 "Thinking" 都靠它。 */
  thoughts: SubagentThoughtView[];
  /**
   * 本轮正在输出的末尾一段（有界，约 1.2k 字）。
   *
   * 只给「进行中气泡」用：正式正文在 message_end 之后才由黑板条目落定。
   * 缺省 = 这一轮没在输出（或刚收工，气泡已经撤掉）。
   */
  streaming?: string;
  /**
   * 上一轮落定的正文（message_end 时留下，上限 4k 字）。
   *
   * 不是每段回答都会落板：主 Agent 常在正文里直接讲完，只把一句结论 post 到黑板。
   * 气泡撤掉后如果没有这条，那几百字就从协作页消失了 —— 人看到的是"闪一下没了"。
   * 面板据此补一条「已落定」的正文（lib/collab/model.ts 的 settledText）。
   */
  settledText?: { text: string; at: number };
}
