import type { AgentMessage } from "../../lib/types.ts";

/**
 * 磁盘快照是不是「屏幕上这段对话」的前缀 —— 也就是一次**只差尾巴**的旧版本。
 *
 * 用途只有一个：agent_end 之后的重载和 SSE 回显抢跑时，判断这份快照是不是
 * 「读盘早于宿主把排队消息写进会话」的旧账。
 */
export function isTranscriptPrefix(
  live: readonly AgentMessage[],
  snapshot: readonly AgentMessage[]
): boolean {
  if (snapshot.length === 0) return false;
  if (snapshot.length > live.length) return false;
  for (let index = 0; index < snapshot.length; index += 1) {
    if (!sameTranscriptEntry(live[index], snapshot[index])) return false;
  }
  return true;
}

/**
 * 两条消息是不是「同一条」。
 *
 * 时间戳是可用的最强凭据（客户端发时刻 / pi 落盘时刻都保留着）；缺失时退回内容
 * 指纹。刻意不比较 deliveryState / clientMessageId：乐观气泡被回显替换时会丢它们，
 * 那不该让整段历史被判成「变过」。
 */
export function sameTranscriptEntry(a: AgentMessage | undefined, b: AgentMessage | undefined): boolean {
  if (!a || !b) return false;
  if (a.role !== b.role) return false;
  const at = (a as { timestamp?: unknown }).timestamp;
  const bt = (b as { timestamp?: unknown }).timestamp;
  if (typeof at === "number" && typeof bt === "number" && at === bt) return true;
  /**
   * 不能要求时间戳相等：用户气泡留的是浏览器发出时刻，磁盘里是宿主落盘时刻，
   * 排队消息甚至能差出整段排队时长。同一条消息只认正文与身份。
   */
  return fingerprint(a) === fingerprint(b);
}

function fingerprint(message: AgentMessage): string {
  const m = message as { content?: unknown; toolCallId?: string; customType?: string };
  try {
    return JSON.stringify([m.content ?? null, m.toolCallId ?? null, m.customType ?? null]);
  } catch {
    return "";
  }
}
