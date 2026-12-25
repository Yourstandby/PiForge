import type { AgentMessage, UserMessage } from "../../lib/types";
import type { FollowUpQueueSnapshot } from "../../lib/follow-up-queue";

export type FollowUpReconcileResult = {
  messages: AgentMessage[];
  /** 队列里已经认领的 id：对应待回显凭据要撤掉，排队期间不该被 TTL 判未送达。 */
  claimedIds: string[];
  changed: boolean;
};

/**
 * 队列快照 → 转录气泡的唯一对账口。
 *
 * 幂等：同一份快照反复跑结果一致，事件先后顺序不再影响结果。
 * 规则保持与原实现相同的可见语义：
 * - 队列里有、气泡是 pending → 原地转 queued（不再要求凭据先登记）；
 * - 气泡是 failed（abort/请求失败竞态误标）但宿主队列确实有这条 → 原地转 queued
 *   （宿主快照是唯一真相，误标的红条要能自愈）；
 * - 气泡已是 queued → 文案跟随队列项（原地编辑）；
 * - 已送达不动（迟到快照不能把上屏的「你」改坏）；
 * - 转录里没有的队列项 → 补一条 queued 气泡；
 * - 队列项消失不在这里删气泡（派发 / 显式删除各走自己的事件）；
 * - 同一 id 多余的 queued / pending 气泡只留第一条，避免重复气泡。
 */
export function reconcileFollowUpQueue(
  messages: readonly AgentMessage[],
  snapshot: FollowUpQueueSnapshot,
): FollowUpReconcileResult {
  const entries = snapshot.items
    .map((item) => ({ id: item.clientMessageId ?? item.id, message: item.message }))
    .filter((entry): entry is { id: string; message: string } => Boolean(entry.id));
  const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
  const claimedIds = entries.map((entry) => entry.id);
  const claimed = new Set(claimedIds);
  const present = new Set<string>();
  let changed = false;
  const next: AgentMessage[] = [];

  for (const message of messages) {
    if (message.role !== "user") {
      next.push(message);
      continue;
    }
    const user = message as UserMessage;
    const id = user.clientMessageId;
    if (!id || !claimed.has(id)) {
      if (id) present.add(id);
      /**
       * 宿主队列里已经没有这条，但气泡还挂着「排队中」：宿主重启 / 队列丢失。
       * 标记未送达（可重试），别让它永远停在「排队中」。派发链路是
       * 先发队列快照再发 follow_up_dispatched，后者会把 failed 转回 pending。
       */
      if (user.deliveryState === "queued") {
        changed = true;
        next.push({ ...user, deliveryState: "failed" as const });
        continue;
      }
      next.push(message);
      continue;
    }
    if (
      present.has(id) &&
      (user.deliveryState === "queued" ||
        user.deliveryState === "pending" ||
        user.deliveryState === "failed")
    ) {
      changed = true;
      continue;
    }
    present.add(id);
    const queued = byId.get(id)!;
    if (user.deliveryState === "pending" || user.deliveryState === "failed") {
      changed = true;
      next.push({ ...user, deliveryState: "queued" as const });
      continue;
    }
    if (
      user.deliveryState === "queued" &&
      typeof user.content === "string" &&
      user.content !== queued.message
    ) {
      changed = true;
      next.push({ ...user, content: queued.message });
      continue;
    }
    next.push(message);
  }

  const additions: AgentMessage[] = entries
    .filter((entry) => !present.has(entry.id))
    .map(
      (entry) =>
        ({
          role: "user",
          content: entry.message,
          timestamp: Date.now(),
          clientMessageId: entry.id,
          deliveryState: "queued" as const,
        }) as UserMessage as AgentMessage,
    );
  if (additions.length > 0) changed = true;
  if (!changed) return { messages: messages as AgentMessage[], claimedIds, changed: false };
  return { messages: [...next, ...additions], claimedIds, changed: true };
}
