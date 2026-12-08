import type { HerdrAgentView } from "@contract/domains/herdr";
import type { SubagentView } from "@contract/domains/subagents";

/**
 * 「面板要不要每秒推进一次 now」的判定。
 *
 * 为什么单独拎出来成纯函数：这一条错了，表现不是报错而是**界面冻住** ——
 * now 不再变，buildView 的 memo 就永远返回同一份视图，状态条时长、右栏节点进度、
 * 空闲倒计时全部停在最后一帧。没人会把它读成"秒表条件写窄了"，只会说
 * 「UI 在跑任务的时候不渲染」。所以判定必须能被单测钉住。
 */

/** 子 Agent 里算「还没完」的状态。thinking（流式输出中、还没调工具）同样在跑。 */
const LIVE_SUBAGENT = new Set(["running", "thinking"]);

/** fleet 里算「还没完」的状态：starting/stopping 也是活的，别在起步那几秒把秒表拆了。 */
const LIVE_FLEET = new Set(["running", "starting", "stopping"]);

export interface ClockInput {
  /** Host 推送「这个会话有活进程」。只有它时才是主 Agent 自己的心跳。 */
  agentRunning: boolean;
  subagents: readonly Pick<SubagentView, "status">[];
  fleet: readonly Pick<HerdrAgentView, "status">[];
}

/**
 * 有任何一位在跑 → 需要秒表。
 *
 * 四条都要算上，少的每一条都对应一种"界面冻住"：
 *  1. agentRunning：主 Agent 自己在跑（Host 推的会话状态）；
 *  2. 子 Agent running/thinking：主 Agent 可能在等它，自己不算 running；
 *  3. fleet starting/stopping：托管进程起来和收尾的那几秒也是活的；
 *  4. 任一子 Agent 有 running 的工具调用：终态记录里也可能还挂着没收尾的调用。
 */
export function needsClock({ agentRunning, subagents, fleet }: ClockInput): boolean {
  if (agentRunning) return true;
  if (subagents.some((agent) => LIVE_SUBAGENT.has(agent.status))) return true;
  if (fleet.some((agent) => LIVE_FLEET.has(agent.status))) return true;
  return false;
}
