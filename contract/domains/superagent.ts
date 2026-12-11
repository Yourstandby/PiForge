/**
 * 驻场 Agent 卡片的线格式（Host → Renderer）。
 *
 * 为什么类型放在 contract 而不是 Host 里：卡片模型是**跨进程契约**，
 * 前端不该 import agent-host。Host 侧的 `agent-host/superagent/card.ts` 负责生产它，
 * 这里只定义形状——形状一改，两边同时红。
 */

export type CardTone = "ok" | "busy" | "attention" | "off";

export interface CardRow {
  id: string;
  title: string;
  /** 右侧小字：状态，不是描述。 */
  meta?: string;
  /** 等人时才有的那一个问题（原文）。 */
  question?: string;
  /** 点击去哪儿；缺省表示这一行不可点。 */
  action?: { kind: "ticket" | "thread" | "decision" | "effect"; ref: string };
}

export interface CardSection {
  kind: "attention" | "working" | "idle" | "wouldAccept" | "dropped" | "problems";
  title: string;
  /** 这一段为空时要显示的话；不给就是空了整段隐藏。 */
  empty?: string;
  rows: CardRow[];
  /** 超上限时剩下的条数。 */
  more?: number;
  /** 只有 problems 段用到：是否让整张卡变色。 */
  alarming?: boolean;
}

export interface SuperagentCard {
  status: { tone: CardTone; label: string; detail?: string };
  sections: CardSection[];
  counts: { open: number; ended: number; decisions: number };
  actions: { id: "pause" | "resume" | "openState"; label: string }[];
}

/** Host 返回体：没启用时只有这一个字段，UI 直接不渲染（不是错误）。 */
export type SuperagentCardResult = SuperagentCard | { enabled: false };
