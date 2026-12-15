/**
 * Per-session event streams for `agent.subscribe`.
 *
 * The host is the only process that sees pi's events. Every wrapper is attached
 * once at creation; events are buffered (bounded) and delivered to subscribers.
 *
 * Reconnect semantics: a subscription created without `fromSeq` resumes at the
 * sequence after the last event delivered to *any* subscriber. That is what
 * makes a Next.js restart seamless: the dead Next connection is gone, the
 * agent keeps running, and the next Next connection receives everything that
 * had not been sent yet.
 */
import { randomUUID } from "node:crypto";
import type { HostEventPayloads } from "../contract/events.ts";
import type { AgentEvent } from "../contract/agent-events.generated.ts";
import { createAgentEventMapper } from "./agent-event-mapper.ts";

export type StreamEvent = HostEventPayloads["agent.event"]["event"];

interface BufferedEvent {
  seq: number;
  event: StreamEvent;
  size: number;
  /** 入流时翻译一次的对外事件；重放直接复用，不重算（mapper 有状态）。 */
  agui: AgentEvent[];
}

interface SessionStream {
  sessionId: string;
  seq: number;
  buffer: BufferedEvent[];
  bufferBytes: number;
  lastDeliveredSeq: number;
  lastDeliveredAt: number;
  listeners: Map<string, SubscriptionState>;
  unsubscribe: () => void;
}

interface SubscriptionState {
  deliver: (event: StreamEvent, seq: number, agui: AgentEvent[]) => void;
  ready: boolean;
  replayEvents: BufferedEvent[];
  pending: BufferedEvent[];
}

export interface SessionStreamSource {
  readonly sessionId: string;
  onEvent(listener: (event: StreamEvent) => void): () => void;
  onDestroy(callback: () => void | Promise<void>): void;
}

export interface SessionSubscription {
  readonly id: string;
  readonly sessionId: string;
  readonly lastSeq: number;
  /** Deliver the replay buffer, then flush events that arrived in between. */
  activate(): void;
  unsubscribe(): void;
}

const MAX_BUFFER_EVENTS = 2_000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

const streams = new Map<string, SessionStream>();

function trimBuffer(stream: SessionStream): void {
  while (
    stream.buffer.length > MAX_BUFFER_EVENTS ||
    (stream.bufferBytes > MAX_BUFFER_BYTES && stream.buffer.length > 1)
  ) {
    const removed = stream.buffer.shift();
    if (!removed) break;
    stream.bufferBytes -= removed.size;
  }
}

function deliverTo(
  stream: SessionStream,
  state: SubscriptionState,
  id: string,
  entry: BufferedEvent,
): void {
  const { seq } = entry;
  try {
    state.deliver(entry.event, seq, entry.agui);
    if (seq > stream.lastDeliveredSeq) {
      stream.lastDeliveredSeq = seq;
      stream.lastDeliveredAt = Date.now();
    }
  } catch {
    // A dead subscriber must not take the stream down — and it must not move
    // the watermark either: `deliver` throwing means those bytes never left
    // this process. The counter above only runs after a successful call, so
    // throwing (instead of silently returning false) is what keeps a dead
    // socket from poisoning `lastDeliveredSeq`.
    stream.listeners.delete(id);
  }
}

/** 入流：编号、入缓冲、发给订阅者（含未 activate 的）。 */
function ingestEvent(stream: SessionStream, event: StreamEvent, agui: AgentEvent[]): void {
  stream.seq += 1;
  const size = JSON.stringify(event).length;
  const buffered: BufferedEvent = { seq: stream.seq, event, size, agui };
  stream.buffer.push(buffered);
  stream.bufferBytes += size;
  trimBuffer(stream);

  for (const [id, state] of stream.listeners) {
    if (state.ready) {
      deliverTo(stream, state, id, buffered);
    } else {
      state.pending.push(buffered);
    }
  }
}

/**
 * 补一条宿主自己产生的对外事件（不是 pi 发来的），例如审批对话框的 interrupt/resume。
 * 走同一条 seq 与订阅路径，重连补发照旧；pi 侧 event 用占位形状 `host.agui`，
 * 界面按不认识的 type 忽略，外部客户端读 agui 字段。
 */
export function publishAgentSignal(sessionId: string, agui: AgentEvent[]): void {
  const stream = streams.get(sessionId);
  if (!stream || agui.length === 0) return;
  ingestEvent(stream, { type: "host.agui" } as unknown as StreamEvent, agui);
}

/** Attach a wrapper exactly once. Idempotent for an already attached id. */
export function attachSessionStream(source: SessionStreamSource): void {
  if (streams.has(source.sessionId)) return;

  const stream: SessionStream = {
    sessionId: source.sessionId,
    seq: 0,
    buffer: [],
    bufferBytes: 0,
    lastDeliveredSeq: 0,
    lastDeliveredAt: 0,
    listeners: new Map(),
    unsubscribe: () => {},
  };
  streams.set(source.sessionId, stream);
  const mapper = createAgentEventMapper(source.sessionId);

  stream.unsubscribe = source.onEvent((event) => {
    ingestEvent(stream, event, mapper.map(event));
  });

  source.onDestroy(() => {
    stream.unsubscribe();
    stream.listeners.clear();
    streams.delete(source.sessionId);
  });
}

export function hasSessionStream(sessionId: string): boolean {
  return streams.has(sessionId);
}

export function getSessionStreamSeq(sessionId: string): number | null {
  const stream = streams.get(sessionId);
  return stream ? stream.seq : null;
}

/**
 * 流的两条水位，供 keepAlive 体检用。
 *
 * - `seq`：host 已经产生的最后一条事件序号（与有没有人订阅无关）。
 * - `lastDeliveredSeq`：host 认为已经交给某个订阅的最后一条。
 *
 * 浏览器的 "我真正收到的最后一条" 与这两个值一比，就能判断 is 是
 * "host 没产出" / "产出了但投递链路断了" / "投递水位虚高"。
 */
export interface SessionStreamState {
  seq: number;
  lastDeliveredSeq: number;
}

export function getSessionStreamState(sessionId: string): SessionStreamState | null {
  const stream = streams.get(sessionId);
  return stream ? { seq: stream.seq, lastDeliveredSeq: stream.lastDeliveredSeq } : null;
}

/**
 * Subscribe to a session stream. Returns null when the session is not attached
 * (unknown or already destroyed).
 */
export function subscribeSessionStream(
  sessionId: string,
  fromSeq: number | undefined,
  deliver: (event: StreamEvent, seq: number, agui: AgentEvent[]) => void,
): SessionSubscription | null {
  const stream = streams.get(sessionId);
  if (!stream) return null;

  const start = fromSeq ?? stream.lastDeliveredSeq + 1;
  const oldest = stream.buffer[0]?.seq ?? stream.seq + 1;
  const effectiveStart = Math.max(start, oldest);
  const replayEvents = stream.buffer.filter((entry) => entry.seq >= effectiveStart);

  const id = randomUUID();
  const state: SubscriptionState = {
    deliver,
    ready: false,
    replayEvents,
    pending: [],
  };
  stream.listeners.set(id, state);

  return {
    id,
    sessionId,
    lastSeq: stream.seq,
    activate(): void {
      const current = stream.listeners.get(id);
      if (!current) return;
      for (const entry of current.replayEvents) {
        deliverTo(stream, current, id, entry);
        if (!stream.listeners.has(id)) return;
      }
      current.replayEvents = [];
      current.ready = true;
      const pending = current.pending.sort((a, b) => a.seq - b.seq);
      current.pending = [];
      for (const entry of pending) {
        deliverTo(stream, current, id, entry);
        if (!stream.listeners.has(id)) return;
      }
    },
    unsubscribe(): void {
      stream.listeners.delete(id);
    },
  };
}

/** Test helper: drop all streams without touching wrappers. */
export function resetSessionStreamsForTest(): void {
  for (const stream of streams.values()) {
    stream.unsubscribe();
    stream.listeners.clear();
  }
  streams.clear();
}
