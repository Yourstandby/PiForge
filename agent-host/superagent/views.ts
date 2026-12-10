/**
 * views：面板要的数据，一次查完。
 *
 * 为什么放在 Host 而不是 React 里：面板三百行以后就没人能回答"这个数字从哪来的"。
 * 这里每个桶都直接对应一条域事实（`ticketStage` / Decision.kind / 回执状态 / effect 失败数），
 * 面板只负责画，不做判断。
 *
 * 原则（docs/005）：先列等人处理的事；健康状态不占地方；一条记录永远能追到它的理由。
 */
import { ticketStage, type Decision, type Ticket } from "../../packages/superagent-core/src/core/index.ts";
import type { SuperagentStore } from "./store.ts";
import type { Effects } from "./effects.ts";
import type { OutboxReceipt } from "./outbox.ts";

export interface TicketRow {
  id: string;
  title: string;
  updatedAt: string;
  /** 等人时的具体动作：交付失败 / 等人回答 / 等人评审 / 受阻 / 失败。 */
  action?: "delivery" | "answer" | "review" | "blocked" | "failed";
  /** 等人回答时的问题原文。 */
  question?: string;
}

export interface AcceptedWouldRow {
  decisionId: string;
  threadKey: string;
  at: string;
  title?: string;
  scope?: string;
  rules?: string[];
  policyVersion?: string;
}

export interface Overview {
  /** 等人：需要他现在动手的。 */
  person: TicketRow[];
  /** 在干或排队。 */
  working: TicketRow[];
  /** 干完一轮、没有未回答问题的。 */
  idle: TicketRow[];
  /** observe 模式下"它本来会接的单"。 */
  wouldAccept: AcceptedWouldRow[];
  /** 没发出去的话，带原因。 */
  droppedMessages: { id: string; ticketId?: string; reason?: string; text: string }[];
  /** 连续失败三次以上的副作用。 */
  struggling: { kind: string; key: string; attempts: number; error: string }[];
  counts: { open: number; ended: number; decisions: number };
}

const row = (ticket: Ticket): TicketRow => {
  const stage = ticketStage(ticket);
  return {
    id: ticket.id,
    title: ticket.title,
    updatedAt: ticket.updatedAt,
    ...(stage.stage === "person" ? { action: stage.action } : {}),
    ...(ticket.attention ? { question: ticket.attention.question } : {}),
  };
};

/** 一条决定里"本来会接什么"——只认 observe 记下的那条 audit。 */
export function wouldAcceptOf(decision: Decision): AcceptedWouldRow | undefined {
  if (decision.kind !== "ignore" || !decision.audit) return undefined;
  const audit = decision.audit as { wouldAccept?: { title?: string; scope?: string; rules?: string[] }; policyVersion?: string };
  if (!audit.wouldAccept) return undefined;
  return {
    decisionId: decision.id,
    threadKey: decision.threadKey,
    at: decision.at,
    ...(audit.wouldAccept.title ? { title: audit.wouldAccept.title } : {}),
    ...(audit.wouldAccept.scope ? { scope: audit.wouldAccept.scope } : {}),
    ...(audit.wouldAccept.rules ? { rules: audit.wouldAccept.rules } : {}),
    ...(audit.policyVersion ? { policyVersion: audit.policyVersion } : {}),
  };
}

export function overview(store: SuperagentStore, effects?: Effects): Overview {
  const open = store.tickets.open();
  const ended = store.tickets.list().length - open.length;
  const person: TicketRow[] = [];
  const working: TicketRow[] = [];
  const idle: TicketRow[] = [];
  for (const ticket of open) {
    const stage = ticketStage(ticket);
    if (stage.stage === "person") person.push(row(ticket));
    else if (stage.stage === "idle") idle.push(row(ticket));
    else working.push(row(ticket));
  }
  const decisions = store.decisions.list(200);
  const wouldAccept = decisions.map(wouldAcceptOf).filter((item): item is AcceptedWouldRow => !!item);
  const dropped: OutboxReceipt[] = store.receipts.dropped(50);
  return {
    person,
    working,
    idle,
    wouldAccept,
    droppedMessages: dropped.map((receipt) => ({
      id: receipt.id,
      ...(receipt.message.ticketId ? { ticketId: receipt.message.ticketId } : {}),
      ...(receipt.reason ? { reason: receipt.reason } : {}),
      text: receipt.message.text,
    })),
    struggling: effects?.struggling().map(({ kind, key, attempts, error }) => ({ kind, key, attempts, error })) ?? [],
    counts: { open: open.length, ended, decisions: decisions.length },
  };
}
