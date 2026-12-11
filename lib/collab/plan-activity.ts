/**
 * 协作页的计划进度：从 Host 推来的 activity 里折叠（纯函数，可单测）。
 *
 * 聊天页的 planProgress 来自会话消息流；协作页没有那条流（它订阅黑板 + agents）。
 * 两边必须在**同一处**折叠，否则同一个 plan 在"单 Agent"和"协作"两个视图里能显示成
 * 不同的步数 —— 那正是上一轮"同一段话两处显示不一样"的同类错误。
 */
import { PLAN_TOOL_NAME, applyPlanCall, type PlanProgress } from "../plan-progress.ts";


/**
 * 从活活动里折叠出「这一轮的计划」——协作页版的 planProgress。
 *
 * 为什么不复用 useAgentSession：协作页没有会话消息流（它订阅的是黑板 + agents 推送），
 * 拿不到 plan 的 toolCall 参数。Host 现在把它们随 activity 推下来了（session-activity 里
 * 只对 plan 保留原始参数），这里用和聊天页**同一个** applyPlanCall 折叠，口径不分叉。
 *
 * 顺序即时间序：早上的计划被后面的 update 逐步推进。
 */
export function planFromActivity(
  calls: readonly { name: string; args?: unknown }[] | undefined,
): PlanProgress | null {
  if (!calls || calls.length === 0) return null;
  let progress: PlanProgress | null = null;
  for (const call of calls) {
    if (call.name !== PLAN_TOOL_NAME) continue;
    progress = applyPlanCall(progress, call.args);
  }
  return progress;
}
