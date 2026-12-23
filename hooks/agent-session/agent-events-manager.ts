import type { AgentMessage } from "@/lib/types";
import type { NeedsTrustPayload } from "@/lib/trust-types";

/**
 * Events pushed from server to client via SSE. Each variant is discriminated
 * by `type`, so `switch (event.type)` narrows automatically — no `as` casts
 * needed at call sites.
 *
 * Note: the server-side `AgentEvent` in `agent-host/rpc-manager.ts` is intentionally
 * a separate, broader type — the server only forwards pi's events without
 * narrowing, and the two runtimes should not share a type.
 */
export type ExtensionUiRequestEvent = {
  type: "extension_ui_request";
  id: string;
  method: "confirm" | "select" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
};

export type ExtensionUiNotifyEvent = {
  type: "extension_ui_notify";
  message: string;
  notifyType?: "info" | "warning" | "error";
};

export type AgentEvent =
  | { type: "connected"; sessionId: string }
  | { type: "agent_start" }
  | { type: "agent_end" }
  | { type: "agent_settled" }
  | { type: "agent_error"; errorMessage: string }
  | { type: "message_start"; message: Partial<AgentMessage> }
  | { type: "message_update"; message: Partial<AgentMessage> }
  | { type: "message_end"; message: AgentMessage }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      parentToolCallId?: string;
      args?: unknown;
    }
  | {
      /** 执行中的增量输出（bash 边跑边吐日志）：用于工具卡实时渲染。 */
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args?: unknown;
      partialResult?: unknown;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName?: string;
      parentToolCallId?: string;
      isError?: boolean;
      durationMs?: number;
      result?: unknown;
    }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; errorMessage?: string }
  | { type: "auto_retry_end" }
  | { type: "auto_compaction_start" }
  | { type: "compaction_start" }
  | {
      type: "auto_compaction_end";
      errorMessage?: string;
      aborted?: boolean;
      reason?: CompactionTriggerReason;
      result?: CompactionResultView;
    }
  | {
      type: "compaction_end";
      errorMessage?: string;
      aborted?: boolean;
      reason?: CompactionTriggerReason;
      result?: CompactionResultView;
    }
  | { type: "queue_update"; steering: readonly string[]; followUp: readonly string[] }
  | { type: "session_info_changed"; name?: string }
  | {
      type: "follow_up_queue_update";
      revision: number;
      items: Array<{
        id: string;
        message: string;
        attachmentCount: number;
        createdAt: number;
        clientMessageId?: string;
      }>;
      sessionId?: string;
    }
  | {
      /**
       * 宿主把一条排队消息取走、真要开新一轮了（删除队列项 / 失败回滚不发这个）。
       * 前端据此立刻补回「你」的占位气泡，不再等 message_end 回显。
       */
      type: "follow_up_dispatched";
      id: string;
      message: string;
      createdAt?: number;
      clientMessageId?: string;
    }
  | {
      /**
       * 「这条发送没进会话」的回执。
       *
       * 宿主等不到 pi 的 user 回显（abort 会把 steering 队列整队丢掉，卡死的那一轮
       * 也没有 turn 边界可等）时主动说出来，界面才能把气泡从「投递中…」改成
       * 「未送达」并给出重试，而不是让用户一直等一个不会来的回复。
       */
      type: "delivery_state";
      clientMessageId: string;
      state: "lost";
      reason?: string;
    }
  | ExtensionUiRequestEvent
  | ExtensionUiNotifyEvent;

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "failed";

export type CompactionTriggerReason = "manual" | "threshold" | "overflow";

/**
 * pi 在 `compaction_end.result` 里给出的两个数字（Host 原样转发）。
 * 只取「压前 / 压后估算」用于提示，其它字段不参与前端逻辑。
 */
export interface CompactionResultView {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}
/**
 * 快速重连阶段的上限。超过之后不再"放弃"，而是把状态标成 failed 并继续以 30s
 * 上限重连 —— 放弃重连等于把"流断了"变成"永远静默"：界面停在「正在思考…」，
 * 用户只能靠点停止触发 agent_end→reloadSession 才看见已经产出的内容。
 */
const MAX_FAST_RECONNECT_ATTEMPTS = 5;
const MAX_RECONNECT_DELAY_MS = 30_000;

export class AgentEventsManager {
  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private agentRunning = false;
  private handleAgentEvent: ((event: AgentEvent) => void) | null = null;
  private statusChangeHandler:
    | ((status: ConnectionStatus, reconnectAttempts: number) => void)
    | null = null;
  /**
   * 断流时发现是 trust 闸门挡住（409）→ 把 payload 交给 UI 弹信任卡片。
   * EventSource 拿不到 409 的响应体，所以只能靠一次额外的探针请求判断。
   */
  private needsTrustHandler: ((payload: NeedsTrustPayload) => void) | null = null;
  private sid: string | null = null;
  private reconnectDelay: number;
  private reconnectAttempts = 0;
  private status: ConnectionStatus = "disconnected";
  /** 最近一次真正收到事件的时间戳；heartbeat 注释帧不更新它。 */
  private lastEventAt = 0;
  /**
   * 最近一次**真正投递到界面**的增量时间戳。
   *
   * 与 lastEventAt 的区别：connect()/retryNow() 会把 lastEventAt 手动重置成"现在"
   * （免得刚重连就弹卡死提示），于是它无法分辨"连上了但一个字节都没来"。卡死自愈
   * 必须靠这个只由 onmessage 更新的时间戳。
   */
  private lastRealEventAt = 0;
  /**
   * 已经收到的最后一个事件序号（SSE 的 id:）。
   *
   * 重连时把它带给服务端，host 就从「浏览器真正拿到的那一条」之后续发。
   * 不带的话 host 会从「它自己最后投递的序号」续发——两者在断流瞬间并不相等，
   * 中间那几条会永久消失（界面少一段内容，刷新一下才又出现）。
   */
  private lastSeq = 0;
  /** lastSeq 属于哪个会话；换会话必须清零，序号是按会话递增的。 */
  private lastSeqSid: string | null = null;
  /**
   * 「宿主刚把排队消息取走、新一轮还没到」的宽限窗口（截止时间戳）。
   *
   * 排队的后续消息由宿主在上一轮 agent_end→agent_settled 之后派发：这段时间
   * 渲染进程手里 agentRunning 已经是 false（agent_end 早就收到了），可新一轮的
   * agent_start 还没到。以前 onerror 只认 agentRunning —— 这个窗口里一断流就直接
   * disconnect 且不再重连，排队那一条的 agent_start / 增量全部落空：界面上就是
   * 「排队的消息发出去了，对话没有后续」，刷新才好。
   */
  private expectingRunUntil = 0;
  /** 最近一次看到队列快照时的条数，用来识别「宿主把某条取走了」。 */
  private lastQueueLength = 0;

  constructor(reconnectDelay = 1000) {
    this.reconnectDelay = reconnectDelay;
  }

  /** 宿主取走排队消息后，等新一轮 agent_start 的宽限时长。 */
  static queueDispatchGraceMs = 120_000;

  private setStatus(newStatus: ConnectionStatus) {
    this.status = newStatus;
    this.statusChangeHandler?.(newStatus, this.reconnectAttempts);
  }

  setStatusChangeHandler(
    handler: ((status: ConnectionStatus, reconnectAttempts: number) => void) | null
  ) {
    this.statusChangeHandler = handler;
  }

  setNeedsTrustHandler(handler: ((payload: NeedsTrustPayload) => void) | null) {
    this.needsTrustHandler = handler;
  }

  /**
   * 探一次 trust 闸门（`?probe=trust` 不会启会话）。
   *
   * 为什么不直接用 EventSource 的响应：SSE 走的是 EventSource，409 只会变成
   * onerror，body 永远读不到 —— 界面就停在「断流重连」，用户既看不到框也无从信任。
   */
  private probeTrust() {
    const sid = this.sid;
    if (!sid || !this.needsTrustHandler) return;
    void fetch(`/api/agent/${encodeURIComponent(sid)}/events?probe=trust`)
      .then(async (res) => {
        if (res.status !== 409) return;
        const payload = (await res.json()) as NeedsTrustPayload;
        if (payload?.needsTrust && payload.cwd) this.needsTrustHandler?.(payload);
      })
      .catch(() => {
        // 探针失败不影响重连：下一轮 onerror 会再探。
      });
  }

  /** 最近一次收到真实增量事件的时间戳（用于"连上了但一个字节都没来"的卡死判定）。 */
  getLastEventAt() {
    return this.lastEventAt;
  }

  /** 最近一次真实增量到达的时间（未被 connect 的重连簿记污染）。 */
  getLastRealEventAt() {
    return this.lastRealEventAt;
  }

  /**
   * 立刻重连并清零退避计数。断流提示上的「立即重连」按钮、以及 agentRunning
   * 期间的外部看护都会调它。重连后 host 会从自己最后投递的序号续发，不丢增量。
   */
  retryNow() {
    if (!this.sid) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.lastEventAt = Date.now();
    this.connect(this.sid, true, this.agentRunning);
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  setAgentRunning(running: boolean) {
    this.agentRunning = running;
    if (!running) {
      // 本轮结束：退避计数属于「上一轮的断流」，带进下一轮会让新一轮刚发出的
      // 那次 connect 之前的间隙被判成「正在重连」，于是每次发消息都闪一下断流提示。
      //
      // 这里绝不能断流：宿主在 agent_end 之后紧接着派发排队消息
      // （follow_up_queue_update → follow_up_dispatched → agent_start），
      // 一收到 agent_end 就翻 false 并 close 会把这一串挡在门外 —— 排队的
      // 下一轮 / 终止后立刻派发的那条就「发了不显示」。流留到显式
      // disconnectStream()（切会话）、下一次 connect() 或 cleanup()。
      this.reconnectAttempts = 0;
    }
  }

  getAgentRunning() {
    return this.agentRunning;
  }

  setEventHandler(handler: (event: AgentEvent) => void) {
    this.handleAgentEvent = handler;
  }

  getEventSource() {
    return this.eventSource;
  }

  connect(sid: string, resetAttempts = true, expectRunning?: boolean) {
    this.sid = sid;
    if (resetAttempts) {
      this.reconnectAttempts = 0;
    }
    // Callers (use-agent-events.connectEvents) may fire connect() before the
    // React [agentRunning] effect has propagated setAgentRunning(true). Pass
    // expectRunning to express intent synchronously so an early onerror takes
    // the reconnect path instead of silently disconnecting (which left the UI
    // stuck on "Waiting for model…").
    if (expectRunning !== undefined) this.agentRunning = expectRunning;
    this.disconnect();
    this.setStatus("connecting");
    this.lastEventAt = Date.now();

    if (this.lastSeqSid !== sid) {
      this.lastSeq = 0;
      this.lastSeqSid = sid;
      this.lastQueueLength = 0;
      this.expectingRunUntil = 0;
    }
    const base = `/api/agent/${encodeURIComponent(sid)}/events`;
    const es = new EventSource(
      this.lastSeq > 0 ? `${base}?lastEventId=${this.lastSeq}` : base
    );
    this.eventSource = es;

    es.onopen = () => {
      if (this.eventSource === es) {
        this.reconnectAttempts = 0;
        this.setStatus("connected");
      }
    };

    es.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data) as AgentEvent;
        this.lastEventAt = Date.now();
        this.lastRealEventAt = Date.now();
        const seq = Number(e.lastEventId);
        if (Number.isFinite(seq) && seq > 0) this.lastSeq = seq;
        this.noteQueueDispatchExpectation(event);
        // 开发期流式诊断：确认 SSE 是"一小块一小块"到达的。
        // F12 → Network → EventStream 应能与这里的日志一一对应。
        if (process.env.NODE_ENV !== "production" && event.type === "message_update") {
          const content = (event.message as { content?: unknown } | undefined)?.content;
          const text = Array.isArray(content)
            ? content
                .map((block) => (block as { text?: string })?.text ?? "")
                .join("")
            : "";
          console.debug("[sse] message_update", {
            at: Math.round(performance.now()),
            chars: text.length,
            tail: text.slice(-24),
          });
        }
        this.handleAgentEvent?.(event);
      } catch (err) {
        console.error("Failed to parse agent event", { data: e.data, error: err });
      }
    };

    es.onerror = () => {
      if (this.eventSource !== es) return;
      // 队列刚被宿主取走的那一小段里，真正的一轮马上就要开始：此时断流不能
      // 当成「空闲所以不用重连」，否则排队消息的后续就永远收不到了。
      const expectingRun = Date.now() < this.expectingRunUntil;
      if (!this.agentRunning && !expectingRun) {
        this.disconnect();
        this.setStatus("disconnected");
        return;
      }

      this.disconnect();
      this.reconnectAttempts++;
      // 断流最常见的原因之一就是 trust 闸门 409：探一次，是它就把信任卡片弹出来。
      this.probeTrust();
      // 超过快速阶段后状态标 failed（UI 会提示可点「立即重连」），但后台继续重连。
      this.setStatus(
        this.reconnectAttempts > MAX_FAST_RECONNECT_ATTEMPTS ? "failed" : "connecting"
      );
      // Exponential backoff: 1s, 2s, 4s, 8s, 16s, 之后固定 30s。
      const delay = Math.min(
        MAX_RECONNECT_DELAY_MS,
        this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1)
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        // 同一个宽限窗口在重连落点也要认：排队消息刚被宿主取走时 agentRunning
        // 仍是 false，只看它就会把刚排上的这次重连又放弃掉。
        const stillExpectingRun = Date.now() < this.expectingRunUntil;
        if ((this.agentRunning || stillExpectingRun) && this.sid) {
          this.connect(this.sid, false);
        }
      }, delay);
    };
  }

  /**
   * 队列条数变少 = 宿主把那条取走并开始新一轮。
   *
   * agent_start 抵达之前都算「马上有事发生」，记一个宽限窗口给 onerror 用。
   * 一到 agent_start 就提前作废：真在跑的时候本来就走重连分支。
   */
  private noteQueueDispatchExpectation(event: AgentEvent) {
    if (event.type === "agent_start") {
      this.expectingRunUntil = 0;
      return;
    }
    if (event.type !== "follow_up_queue_update") return;
    const items = Array.isArray(event.items) ? event.items.length : 0;
    if (items < this.lastQueueLength) {
      this.expectingRunUntil = Date.now() + AgentEventsManager.queueDispatchGraceMs;
    }
    this.lastQueueLength = items;
  }

  disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  /** 切会话等显式收尾：空闲后流不再自动断开，由这里关掉。 */
  disconnectStream() {
    this.disconnect();
    this.reconnectAttempts = 0;
    this.setStatus("disconnected");
  }

  cleanup() {
    this.needsTrustHandler = null;
    this.disconnect();
    this.sid = null;
    this.lastSeq = 0;
    this.lastSeqSid = null;
    this.handleAgentEvent = null;
    this.lastRealEventAt = 0;
    this.expectingRunUntil = 0;
    this.lastQueueLength = 0;
    this.setStatus("disconnected");
  }}
