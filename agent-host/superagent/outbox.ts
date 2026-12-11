/**
 * EffectOutbox：消息的幂等与保序（docs/003「Channel failure」的收窄版）。
 *
 * 一条纪律：**Engine 在事务里只入队，发出去是 effect 的事**。
 *   - id 入过库就永不重复入队：重复的 acknowledgement 不会刷屏；
 *   - 一条一次、队列顺序即发言顺序（同一个工单的"收到"必在"结果"之前）；
 *   - 会话没了（404/410）→ dropped 并留原因，不再重试；源关了 → Later，等它回来；
 *   - 任何失败都留在回执上，面板只看这个表就知道"哪句话没发出去、为什么"。
 */
import type { OutboundMessage, Outbox, ReplyStatus } from "../../packages/superagent-core/src/core/index.ts";
import type { Effects } from "./effects.ts";
import { Later } from "./effects.ts";
import type { SuperagentStore } from "./store.ts";

export interface OutboxReceipt {
  id: string;
  message: OutboundMessage;
  status: ReplyStatus;
  reason?: string;
}

/** 发送结果：发出去了 / 这个会话永远不会接收（删了、锁了）/ 现在发不了但以后可以。 */
export type SendResult = "sent" | "gone" | "waiting";

export interface OutboxOptions {
  /** 真正发一条消息；抛错则按 effect 退避重试。 */
  send: (message: OutboundMessage) => Promise<SendResult>;
  log?: (message: string) => void;
}

export class EffectOutbox implements Outbox {
  private readonly store: SuperagentStore;
  private readonly effects: Effects;
  private readonly options: OutboxOptions;

  constructor(store: SuperagentStore, effects: Effects, options: OutboxOptions) {
    this.store = store;
    this.effects = effects;
    this.options = options;
    effects.handle("reply", async (payload) => {
      await this.deliver(payload as OutboundMessage);
    }, { retry: [5_000, 300_000], ordered: true });
  }

  /** 幂等入队：同一个 id 第二次调用什么都不做（保留第一次的正文）。 */
  send(message: OutboundMessage): void {
    if (this.store.receipts.get(message.id)) return;
    this.store.receipts.put({ id: message.id, message, status: "pending" });
    this.effects.enqueue("reply", message.id, message);
  }

  status(id: string): ReplyStatus | undefined {
    return this.store.receipts.get(id)?.status;
  }

  /** 撤一条还没发出去的消息：队列里删掉，回执记 dropped。 */
  withdraw(id: string): void {
    const receipt = this.store.receipts.get(id);
    if (!receipt || receipt.status !== "pending") return;
    this.effects.cancel("reply", id);
    this.store.receipts.put({ ...receipt, status: "dropped", reason: "withdrawn" });
  }

  /** 一次投递；effect 的 ordered 保证同一时刻只有一条在飞。 */
  private async deliver(message: OutboundMessage): Promise<void> {
    const receipt = this.store.receipts.get(message.id);
    if (!receipt || receipt.status !== "pending") return; // 已撤或已发：静默放过
    const result = await this.options.send(message);
    if (result === "sent") {
      this.store.receipts.put({ ...receipt, status: "sent" });
      return;
    }
    if (result === "gone") {
      this.store.receipts.put({ ...receipt, status: "dropped", reason: "channelGone" });
      this.options.log?.(`消息 ${message.id} 被丢弃：会话已不接收`);
      return;
    }
    throw new Later(); // 源关了/暂时发不了：不计失败，过一会儿再来
  }
}
