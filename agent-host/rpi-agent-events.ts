/**
 * rpi 帧 → 桌面事件词汇（`applyAgentEvent` 认识的那套）。
 *
 * 关键事实（上游 `crates/rpi-cli/src/rpc/events.rs`）：默认的快照模式下，
 * `message_update` 帧**带着完整的 assistant 消息**：
 *
 *   {"type":"message_update","message":{"kind":"assistant","content":[…],…},
 *    "assistantMessageEvent":{…},"eventType":"text_delta","delta":"…"}
 *
 * 也就是说它和 pi 的 `message_update`（`{type, message}`）几乎是同一个东西 ——
 * 这条映射是 1:1，不需要在前端再实现一套增量拼装。
 *
 * 只有在 `messageUpdates:"compact-deltas"` 模式下帧里才没有 `message`，
 * 那种情况这里退化成"自己累加文本"，并在事件上打 `degraded:true`，
 * 免得将来有人以为两模式等价。
 *
 * 状态（累加缓冲）跟着会话走，所以它是一个有状态的小机件而不是纯函数。
 */
import { readTextDelta, type RpiEventFrame } from "./runtimes/rpi-protocol.ts";

export interface RpiEventMapperOptions {
  now?: () => number;
}

/** 与 pi 对齐的事件；字段由 applyAgentEvent 消费。 */
export type MappedAgentEvent = Record<string, unknown>;

export class RpiEventMapper {
  private readonly now: () => number;
  private deltaBuffer = "";
  private sawDeltaOnlyStream = false;
  private running = false;

  constructor(options: RpiEventMapperOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * prompt 发出前调用：只重置缓冲。
   *
   * **不伪造 agent_start** —— 实测 rpi 自己会发（`agent_start`/`turn_start`），
   * 我们再补一条就成了两条。上游的 `agent_start` 走 push() 原样透传，
   * reducer 一样能进 running 阶段。
   */
  begin(): MappedAgentEvent[] {
    this.deltaBuffer = "";
    this.sawDeltaOnlyStream = false;
    return [];
  }

  /** 一条上游帧可能产出 0 或 1 个事件；认不出的原样透传，交给前端忽略。 */
  push(frame: RpiEventFrame): MappedAgentEvent[] {
    if (frame.type === "message_update") {
      const message = frame.message;
      if (message && typeof message === "object" && !Array.isArray(message)) {
        // 快照模式：直接就是 pi 的形状。
        const mapped: MappedAgentEvent = { type: "message_update", message };
        if (typeof frame.eventType === "string") mapped.eventType = frame.eventType;
        return [mapped];
      }
      // 紧凑增量模式：只能自己累加，并明确标注这是降级路径。
      const delta = readTextDelta(frame);
      if (delta === null) return [];
      this.sawDeltaOnlyStream = true;
      this.deltaBuffer += delta;
      return [
        {
          type: "message_update",
          degraded: true,
          message: {
            kind: "assistant",
            content: [{ type: "text", text: this.deltaBuffer }],
            timestamp: this.now(),
          },
        },
      ];
    }

    if (frame.type === "session_entry_committed") {
      /**
       * 这条**不在这里发 message_end**：宿主自己会用 get_messages 物化
       * （rpi-sessions.ts 的 materializeCommittedEntry）。两边都发，前端就把同一条
       * 回答追加两次 —— 截图里「同一条回答出现两遍、本轮算成 2 次请求」正是这个。
       * 帧里即使带着 entry 正文也不发：正文归宿主那一份，单一来源。
       */
      this.sawDeltaOnlyStream = false;
      return [];
    }

    if (frame.type === "agent_start") {
      this.running = true;
      return [frame];
    }

    if (frame.type === "agent_end") {
      this.running = false;
      return [frame];
    }

    if (frame.type === "error") {
      const message =
        typeof frame.message === "string"
          ? frame.message
          : typeof frame.errorMessage === "string"
            ? frame.errorMessage
            : "rpi 报错（未提供原因）";
      return [{ type: "agent_error", errorMessage: message }];
    }

    return [frame];
  }

  /**
   * 一轮结束时的收尾。`agent_end` 由上游发（push 透传），这里只做兜底：
   * 万一跑在 compact-deltas 模式下、且上游没给 message_end，就把累加的文本
   * 作为一条 message_update 抛出去，免得用户看到的是空回复。
   */
  settle(): MappedAgentEvent[] {
    this.running = false;
    const events: MappedAgentEvent[] = [];
    if (this.sawDeltaOnlyStream && this.deltaBuffer) {
      events.push({
        type: "message_update",
        degraded: true,
        message: {
          kind: "assistant",
          content: [{ type: "text", text: this.deltaBuffer }],
          timestamp: this.now(),
        },
      });
    }
    this.deltaBuffer = "";
    this.sawDeltaOnlyStream = false;
    return events;
  }
}

/** 从 entry/帧里宽松地找一个消息对象：字段名上游改过，几种都认。 */
function pickMessage(candidate: unknown): Record<string, unknown> | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  for (const key of ["message", "entry"]) {
    const nested = record[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const inner = nested as Record<string, unknown>;
      if (typeof inner.kind === "string" || typeof inner.role === "string") return inner;
    }
  }
  if (typeof record.kind === "string" || typeof record.role === "string") return record;
  return null;
}
