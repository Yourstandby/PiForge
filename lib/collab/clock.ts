import type { HerdrAgentView } from "@contract/domains/herdr";
import type { SessionActivityView } from "@contract/domains/session-activity";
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
/**
 * activity 多久没动就当作已经停了。
 *
 * Host 在流式输出期间每秒刷一次 updatedAt（session-activity 的 message_update），
 * 所以两分钟没有任何推进 = 这一轮真的不在跑（进程被杀 / 推送断了 / agent_end 丢了）。
 * 阈值要明显大于最长的一次模型静默，否则会把正常的长回答判成卡死。
 */
export const ACTIVITY_STALE_MS = 120_000;

export interface ActivityLivenessInput {
  sessionId: string;
  /** 常驻会话集合：会话拉起来过一次就一直在这里，不代表在跑。 */
  sessions: readonly string[];
  activity: readonly Pick<SessionActivityView, "sessionId" | "status" | "updatedAt">[];
  now: number;
}

/**
 * 主 Agent 在不在跑：true / false / null（这一帧没有可用依据）。
 *
 * 三个坑一次说清：
 *   1. 会话在 sessions 里 ≠ 在跑。会话注册是一次性的，空闲了也不摘；拿它当 running
 *      就是「明明收工了，底部还挂着 1 个在跑 · 0s」。这里只把 sessions 当弱信号，
 *      而且只在 presence 为 true 时返回 null（未知），绝不返回 true。
 *   2. status 会撒谎：agent_end 那一帧丢了（重连、Host 重启），status 永远停在
 *      working。所以要用 updatedAt 判 stale —— 活着的人每秒都会刷新它。
 *   3. idle 是明确结论，不受 stale 影响。
 */
export function activityRunningOf(input: ActivityLivenessInput): boolean | null {
  const entry = input.activity.find((item) => item.sessionId === input.sessionId);
  if (!entry) {
    /* 有 activity 这个概念但这一位没条目 = 真的没在跑（老 Host 完全不推时另说）。 */
    if (input.activity.length > 0) return false;
    return input.sessions.includes(input.sessionId) ? null : false;
  }
  if (entry.status === "idle") return false;
  return input.now - entry.updatedAt > ACTIVITY_STALE_MS ? false : true;
}

export function needsClock({ agentRunning, subagents, fleet }: ClockInput): boolean {
  if (agentRunning) return true;
  if (subagents.some((agent) => LIVE_SUBAGENT.has(agent.status))) return true;
  if (fleet.some((agent) => LIVE_FLEET.has(agent.status))) return true;
  return false;
}
