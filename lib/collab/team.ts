/**
 * 默认团队：主 Agent + 4 个席位（设计稿里固定在场的 5 个人）。
 *
 * 他们**不是**"假装在干活"的假数据：state=placeholder，状态一律 idle，进度 0，
 * 点位由真实子 Agent 按名字接替（同名即接管，席位卡消失）。设计稿里 Coder 的
 * "74%" 是当初的演示值，这里没有对应的事实来源，所以不写。
 */
export interface TeamSeat {
  id: string;
  name: string;
  /** 席位职责（副标题）。 */
  role: string;
  /** 默认任务说明：接活之前显示"待分配"的语义，不是进行中的活。 */
  task: string;
  /** 交接标签（设计稿里挂在子卡左侧的那几个小字）。 */
  inbound: string;
  illusId: string;
  hue: string;
}

export const TEAM_SEATS: readonly TeamSeat[] = [
  { id: "coder", name: "Coder", role: "实现 · 改造", task: "等待分配任务", inbound: "spec", illusId: "deepseek", hue: "#4D6BFE" },
  { id: "ui", name: "UI", role: "界面 · 视觉", task: "等待分配任务", inbound: "brief", illusId: "gemini", hue: "#4285F4" },
  { id: "qa", name: "QA", role: "回归 · 闸门", task: "等待分配任务", inbound: "impl", illusId: "glm", hue: "#0F62FE" },
  { id: "ops", name: "Ops", role: "发布 · 运维", task: "等待分配任务", inbound: "gate", illusId: "grok", hue: "#111827" },
];
