/**
 * 「主 Agent 此刻在哪个阶段」——界面上那一枚带颜色的阶段徽标。
 *
 * 为什么不用进度条百分比：主 Agent 是多轮的，阶段会反复回退（工具 → 思考 → 工具），
 * 线性进度条一倒退就像出错。徽标只说「现在在做什么」，不声称「完成了几成」。
 *
 * 为什么不用无限呼吸灯：呼吸灯只说明「进程还活着」，不说明在干什么；空转三分钟
 * 和读十个文件在它眼里一模一样。阶段必须由**可命名的事实**推出来。
 */
import type { CollabStatus } from "./model";

export type AgentStage = "thinking" | "tools" | "writing" | "stalled";

/** 多久没有新活动算卡住。与状态条的停滞阈值同源，避免两处口径漂移。 */
export const STAGE_STALL_MS = 90_000;

export interface StageInput {
  status: CollabStatus;
  /** 还没结束的工具调用数（toolTotal − toolDone）。 */
  runningTools: number;
  /** 这一轮正在往外吐正文（进行中气泡有内容）。 */
  streaming: boolean;
  /** 距最近一次真实活动多久（毫秒）。 */
  quietMs: number;
}

/**
 * 优先级：卡住 > 工具 > 出字 > 思考。
 *
 * 卡住排第一是因为它需要人动手；工具在出字之前，因为工具跑着的时候回答还没开始写。
 * 三者都不成立时只剩「在等模型」，那就是思考。
 */
export function stageOf(input: StageInput): AgentStage {
  if (input.quietMs >= STAGE_STALL_MS) return "stalled";
  if (input.runningTools > 0) return "tools";
  if (input.streaming) return "writing";
  return "thinking";
}