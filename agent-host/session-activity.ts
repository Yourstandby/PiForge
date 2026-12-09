/**
 * 主 Agent 的活动采集（供协作面板的 Director 节点与左栏流水使用）。
 *
 * 只采「正在干什么」：工具开始/结束、每轮思考、这一轮结束。不采正文 ——
 * 正文由 board-mirror 在 agent_end 写进黑板，这里再存一份就是两个真源。
 *
 * 有界：工具留最近 24 条、思考 5 段、结果摘录 600 字符。这是给面板画状态用的，
 * 不是日志；无界会让每次 agents 推送的 payload 越长越贵。
 */
import type { SessionActivityView } from "../contract/domains/session-activity.ts";
import type { SubagentThoughtView, SubagentToolCallView } from "../contract/domains/subagents.ts";
import { usageOf } from "./subagents.ts";

const MAX_TOOL_CALLS = 24;
const MAX_THOUGHTS = 5;
const MAX_RESULT_CHARS = 600;
const MAX_DETAIL_CHARS = 300;

interface ActivityEvent {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  message?: { content?: unknown };
}

interface Entry {
  sessionId: string;
  status: SessionActivityView["status"];
  updatedAt: number;
  toolCalls: SubagentToolCallView[];
  thoughts: SubagentThoughtView[];
  turn: number;
  /** 本轮正在输出的末尾一段（有界）：面板的「进行中气泡」用它。 */
  streaming?: string;
}

/** 流式正文只留末尾这么多字：完整正文在 message_end 后由黑板条目给出。 */
const STREAM_TAIL_CHARS = 1_200;
/**
 * 流式推送节流：120ms 一帧。
 *
 * 原来写 500ms 并注释「肉眼就是连续的」——那是估的，实测是肉眼可辨的台阶（每秒两跳），
 * 看上去就是「一顿一顿」。人眼对文字出现的不连续阈值在 ~100ms 附近，240ms 以内基本读作连续，
 * 500ms 明显越界。降到 120ms：约 8 帧/秒，既顺滑，payload 也只多一点点（每帧只带末尾一段，
 * 不是全文重传）。真正的成本上限由「同一时刻只有一个会话在出字」兜住。
 */
const STREAM_THROTTLE_MS = 120;

/** 从 message_update 里取出当前已有的正文（累计，不是增量），只留末尾一段。 */
function streamingTextOf(message: { content?: unknown } | undefined): string {
  const text = contentParts(message)
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("\n")
    .trim();
  return text.length <= STREAM_TAIL_CHARS ? text : text.slice(-STREAM_TAIL_CHARS);
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error("session activity listener failed:", error);
    }
  }
}

function entryFor(sessionId: string): Entry {
  const existing = entries.get(sessionId);
  if (existing) return existing;
  const fresh: Entry = {
    sessionId,
    status: "idle",
    updatedAt: 0,
    toolCalls: [],
    thoughts: [],
    turn: 0,
  };
  entries.set(sessionId, fresh);
  return fresh;
}

function toolDetail(name: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const values = args as Record<string, unknown>;
  const raw =
    name === "bash" || name === "powershell"
      ? values.command
      : values.path ?? values.file_path ?? values.pattern ?? values.query;
  if (typeof raw !== "string") return undefined;
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, MAX_DETAIL_CHARS) : undefined;
}

function resultExcerpt(result: unknown): string | undefined {
  const text =
    typeof result === "string"
      ? result
      : Array.isArray(result)
        ? result
            .map((part) =>
              part && typeof part === "object" && "text" in part
                ? String((part as { text?: unknown }).text ?? "")
                : "",
            )
            .join("\n")
        : "";
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, MAX_RESULT_CHARS) : undefined;
}

function contentParts(message: unknown): Array<Record<string, unknown>> {
  if (!message || typeof message !== "object") return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return typeof content === "string" ? [{ type: "text", text: content }] : [];
  }
  return content.filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === "object");
}

function thinkingOf(message: unknown): string {
  return contentParts(message)
    .filter((part) => part.type === "thinking" && typeof part.thinking === "string")
    .map((part) => String(part.thinking))
    .join("\n")
    .trim()
    .slice(0, 4_000);
}

/**
 * 记一条会话事件。任何异常都吞掉：这是面板的遥测，不能影响主 Agent 的事件流。
 * late-event 的丢弃由 rpc-manager 在调用本函数之前决定 —— 它们不该出现在面板上。
 */
export function recordSessionActivity(sessionId: string, event: unknown): void {
  if (!sessionId) return;
  const typed = event as ActivityEvent;
  if (!typed || typeof typed.type !== "string") return;
  try {
    const entry = entryFor(sessionId);
    const now = Date.now();

    if (typed.type === "tool_execution_start") {
      const name = typed.toolName ?? "tool";
      const detail = toolDetail(name, typed.args);
      entry.toolCalls.push({
        id: typed.toolCallId ?? name + ":" + now,
        name,
        status: "running",
        startedAt: now,
        endedAt: null,
        ...(detail ? { detail } : {}),
      });
      if (entry.toolCalls.length > MAX_TOOL_CALLS) entry.toolCalls.splice(0, entry.toolCalls.length - MAX_TOOL_CALLS);
      entry.status = "working";
      entry.updatedAt = now;
      notify();
      return;
    }

    if (typed.type === "tool_execution_end") {
      const call = [...entry.toolCalls].reverse().find((item) => item.id === typed.toolCallId);
      if (call) {
        call.status = typed.isError ? "error" : "ok";
        call.endedAt = now;
        const excerpt = resultExcerpt(typed.result);
        if (excerpt) call.result = excerpt;
      }
      entry.status = entry.toolCalls.some((item) => item.status === "running") ? "working" : "thinking";
      entry.updatedAt = now;
      notify();
      return;
    }

    /**
     * 流式输出也要推进 updatedAt。
     *
     * 长回答常常一两分钟没有任何工具事件：只靠工具与 message_end 刷新的话，
     * 「还活着」和「推送断了」在时间戳上完全一样 —— 客户端没法把在跑的人
     * 和幽灵工作态区分开，只能二选一（永远 Working，或把长回答误判成卡死）。
     * 这里每秒最多推一次，噪音与一次工具事件同级。
     */
    if (typed.type === "message_update") {
      /** 末尾一段随帧更新（不 notify 也不亏：下一帧就带上了）。 */
      const streaming = streamingTextOf(typed.message);
      if (streaming) entry.streaming = streaming;
      if (now - entry.updatedAt >= STREAM_THROTTLE_MS) {
        entry.status = entry.toolCalls.some((item) => item.status === "running") ? "working" : "thinking";
        entry.updatedAt = now;
        notify();
      }
      return;
    }

    if (typed.type === "message_end") {
      entry.turn += 1;
      const thinking = thinkingOf(typed.message);
      /**
       * 用量必须跟着思考一起留下。
       *
       * 原来这里只存了 { at, turn, thinking }：主 Agent 这一轮的 tokens 与花费
       * 从来没有离开 Host，于是面板上的用量条永远只算得到子 Agent —— 一场没有
       * 子 Agent 的协作就一条账都显示不出来（人看到的就是「计费界面不见了」）。
       * 复用 usageOf 而不是在这里再解析一次：两条链路对 usage 的理解必须一致。
       */
      const usage = usageOf(typed.message);
      /* 这一轮的正文已经落定：半截的流式气泡必须撤掉，否则会和正式条目重复。 */
      entry.streaming = undefined;
      if (thinking || usage) {
        entry.thoughts.push({
          at: now,
          turn: entry.turn,
          thinking: thinking ?? "",
          ...(usage ? { usage } : {}),
        });
        if (entry.thoughts.length > MAX_THOUGHTS) entry.thoughts.splice(0, entry.thoughts.length - MAX_THOUGHTS);
      }
      /* 这一轮还在跑（message_end 后面通常还有工具），状态由工具事件改。 */
      if (entry.status === "idle") entry.status = "thinking";
      entry.updatedAt = now;
      notify();
      return;
    }

    if (typed.type === "agent_end") {
      /**
       * 收尾时把还挂着 running 的工具调用结掉。
       *
       * 原来这里只把 status 压回 idle：一次工具调用只要没等到 tool_execution_end
       * （中断、超时、Host 重启、结果帧丢失），它就永远转圈。人看到的是
       * 「面板显示 Working」「工具行一直转」，而主 Agent 自己转述成
       * 「这条命令没有返回结果」然后带着这个错误认知继续往下说 —— 上一轮就是
       * 这么把 git add 的结果丢掉的（改动其实进了暂存区，它以为没执行）。
       *
       * 标成 error 而不是 ok：没有结果就是没有结果，不能假装成功。
       */
      for (const call of entry.toolCalls) {
        if (call.status !== "running") continue;
        call.status = "error";
        call.endedAt = now;
        call.result ??= "会话结束时仍未收到结果";
      }
      entry.streaming = undefined;
      entry.status = "idle";
      entry.updatedAt = now;
      notify();
    }
  } catch (error) {
    console.error("recordSessionActivity failed:", error);
  }
}

/** 快照：只回有活动的会话，空闲且从未活动的会话不占 payload。 */
export function getSessionActivity(): SessionActivityView[] {
  return [...entries.values()]
    .filter((entry) => entry.updatedAt > 0)
    .map((entry) => ({
      sessionId: entry.sessionId,
      status: entry.status,
      updatedAt: entry.updatedAt,
      toolCalls: entry.toolCalls.map((call) => ({ ...call })),
      thoughts: entry.thoughts.map((thought) => ({ ...thought })),
      ...(entry.streaming ? { streaming: entry.streaming } : {}),
    }));
}

/** 会话销毁：不留下一个永远 working 的幽灵节点。 */
export function forgetSessionActivity(sessionId: string): void {
  if (entries.delete(sessionId)) notify();
}

export function onSessionActivityChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetSessionActivityForTest(): void {
  entries.clear();
  listeners.clear();
}
