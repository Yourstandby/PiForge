/**
 * pi 会话事件 → contract/agent-events.schema.json 里的事件。
 *
 * 为什么要有它：`agent.event` 的载荷一直是 Record<string, unknown>，界面直接读 pi 的
 * 原始形状渲染，对外没有可依赖的形状。对外承诺的那份形状由 schema 定，这里只做一次
 * 有状态的翻译。
 *
 * 状态：一个实例跟着一个会话（在 attachSessionStream 里建），事件必须按 seq 顺序喂。
 * pi 的 message_update 给的是**累计内容**，增量由这里跟前值做差得到。
 * interrupt / resume / state.* 还没有 pi 侧来源（审批走 approval-gate），先不映射。
 */
import type { AgentEvent } from "../contract/agent-events.generated.ts";

export interface AgentEventMapper {
  map(event: unknown): AgentEvent[];
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function messageParts(message: unknown): { text: string; thinking: string } {
  const content = asRecord(message).content;
  if (typeof content === "string") return { text: content, thinking: "" };
  let text = "";
  let thinking = "";
  if (Array.isArray(content)) {
    for (const block of content) {
      const record = asRecord(block);
      if (record.type === "text") text += str(record.text);
      else if (record.type === "thinking") thinking += str(record.thinking);
    }
  }
  return { text, thinking };
}

function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  const content = asRecord(result).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (asRecord(block).type === "text" ? str(asRecord(block).text) : ""))
    .filter(Boolean)
    .join("\n");
}

export function createAgentEventMapper(sessionId: string): AgentEventMapper {
  let runId: string | null = null;
  let runs = 0;
  let anonymous = 0;
  const idsByObject = new WeakMap<object, string>();
  const seen = new Map<string, { text: number; thinking: number }>();

  function messageId(message: unknown): string {
    const id = str(asRecord(message).id);
    if (id) return id;
    if (!message || typeof message !== "object") return `m${(anonymous += 1)}`;
    let existing = idsByObject.get(message as object);
    if (!existing) {
      existing = `m${(anonymous += 1)}`;
      idsByObject.set(message as object, existing);
    }
    return existing;
  }

  function currentRun(): string {
    return runId ?? `${sessionId}#${runs}`;
  }

  return {
    map(event: unknown): AgentEvent[] {
      const record = asRecord(event);
      const type = str(record.type);
      const out: AgentEvent[] = [];

      switch (type) {
        case "agent_start": {
          runs += 1;
          runId = `${sessionId}#${runs}`;
          out.push({ type: "run.started", runId, sessionId });
          break;
        }
        case "agent_end": {
          const id = currentRun();
          runId = null;
          const cancelled = record.aborted === true || record.cancelled === true;
          out.push({ type: "run.finished", runId: id, reason: cancelled ? "cancelled" : "completed" });
          break;
        }
        case "agent_error": {
          const message = str(record.error) || str(record.message) || "agent error";
          const code = str(record.code);
          runId = null;
          out.push(code ? { type: "run.error", message, code } : { type: "run.error", message });
          break;
        }
        case "message_start":
        case "message_update":
        case "message_end": {
          const message = record.message;
          const role = str(asRecord(message).role);
          if (role && role !== "assistant") break;
          const id = messageId(message);
          const parts = messageParts(message);
          const prev = seen.get(id) ?? { text: 0, thinking: 0 };
          if (parts.text.length > prev.text) {
            out.push({ type: "text.delta", messageId: id, delta: parts.text.slice(prev.text) });
          }
          if (parts.thinking.length > prev.thinking) {
            out.push({ type: "thinking.delta", messageId: id, delta: parts.thinking.slice(prev.thinking) });
          }
          if (type === "message_end") seen.delete(id);
          else seen.set(id, { text: parts.text.length, thinking: parts.thinking.length });
          break;
        }
        case "tool_execution_start": {
          out.push({
            type: "tool.start",
            toolCallId: str(record.toolCallId),
            toolName: str(record.toolName),
            args: asRecord(record.args),
          });
          break;
        }
        case "tool_execution_end": {
          const failed = record.isError === true;
          const text = resultText(record.result);
          out.push({
            type: "tool.result",
            toolCallId: str(record.toolCallId),
            ok: !failed,
            ...(text ? (failed ? { error: text } : { output: text }) : {}),
          });
          break;
        }
        default:
          break;
      }
      return out;
    },
  };
}
