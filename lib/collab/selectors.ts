/**
 * 视图派生（纯函数）：两栏都只是消费者，派生逻辑不该长在某个组件里。
 *
 * 为什么单独拿出来：同样的三张表（最近一次工具调用、交接去向、角色行）原先写在
 * CollabBoard 里现算。换一个视图就要再写一遍，而且每次返回新对象会让 memo 失效 ——
 * 这正是「两栏看起来解耦、实际互相拖累」的来源。
 */
import type { CollabAgent, CollabHandoff, CollabStreamItem } from "./model";

export interface ToolPulse {
  text: string;
  at: number;
}

/** 每个人最近一次工具调用：一次遍历，后出现的覆盖先出现的。 */
export function latestToolByAgent(
  stream: readonly CollabStreamItem[],
): Record<string, ToolPulse> {
  const out: Record<string, ToolPulse> = {};
  for (const item of stream) {
    /* 思考项（kind: "note" + thought）的 text 是推理原文，不是工具名 —— 一起排掉， */
    /* 否则节点卡的「刚跑 · X 前」会贴上一整段思考。 */
    if (item.kind !== "tool" || item.thought !== undefined) continue;
    out[item.authorId] = { text: item.text, at: item.at };
  }
  return out;
}

/** 每人最近几条工具调用（新的在后）：右栏卡片要把「这一轮在跑什么」铺开，不是只报一条。 */
export function recentToolsByAgent(
  stream: readonly CollabStreamItem[],
  limit = 3,
): Record<string, Array<{ text: string; tone: string }>> {
  const out: Record<string, Array<{ text: string; tone: string }>> = {};
  for (const item of stream) {
    /**
     * 只要工具调用。
     *
     * 以前只判 kind !== "tool"，但思考项（kind: "note" + thought）的 text 是推理原文，
     * 一进这个表就被当成「最近跑的工具」贴到节点卡上 —— 于是板上出现一整段思考正文。
     * 卡片的位置是「这一轮在跑什么」，正文属于线程与抽屉，不该溢到这里。
     */
    if (item.kind !== "tool" || item.thought !== undefined) continue;
    const list = (out[item.authorId] ??= []);
    list.push({ text: item.text, tone: item.tone });
    if (list.length > limit) list.shift();
  }
  return out;
}

/**
 * 每个准入条件卡在谁身上。
 *
 * 板尾那几条「全部子 Agent 通过校验 0/0」原先只是文字：人看到 0 却点不开，
 * 得自己去一屏节点里找是谁没通过。这里给出「点它该跳到谁」，只列真的能解释
 * 这条条件的 agent；纯黑板条件（交付物/提问）不产生目标。
 */
export function gateTargetsOf(
  agents: readonly CollabAgent[],
  gate: { blockedBy: readonly string[] },
): Partial<Record<string, string[]>> {
  const out: Partial<Record<string, string[]>> = {};
  for (const id of gate.blockedBy) {
    if (id === "verified") {
      const targets = agents.filter((agent) => agent.unverified).map((agent) => agent.id);
      if (targets.length > 0) out[id] = targets;
    } else if (id === "running") {
      const targets = agents
        .filter((agent) => agent.status === "working" || agent.status === "thinking")
        .map((agent) => agent.id);
      if (targets.length > 0) out[id] = targets;
    }
  }
  return out;
}

/** 交接去向查表：解析不到目标的人不进来（半截交接不该在卡上留个空箭头）。 */
export function nextByAgentOf(
  handoffs: readonly CollabHandoff[],
  byId: Record<string, CollabAgent>,
): Record<string, { name: string; label?: string }> {
  const out: Record<string, { name: string; label?: string }> = {};
  for (const handoff of handoffs) {
    const target = byId[handoff.to];
    if (!target) continue;
    out[handoff.from] = { name: target.name, ...(target.inbound ? { label: target.inbound } : {}) };
  }
  return out;
}

/**
 * 角色行：主 Agent 恒定叫「主 Agent」，其余优先用职责，其次任务，最后退回状态文案。
 *
 * 空位席位的 task 与 role 是同一句话（"等待分配任务"），调用方据此判断要不要再画任务行。
 */
export function roleTextOf(agent: CollabAgent, statusLabel: string): string {
  if (agent.role) return agent.role;
  if (agent.seat === "parent") return "主 Agent";
  return agent.task || statusLabel;
}
