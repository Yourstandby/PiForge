import { buildSessionContext, getLeafId, getSessionEntriesTailAsync, getSessionName, listSessionsPage, resolveSessionPath } from "@/lib/session-reader";
import type { AgentMessage } from "@/lib/types";

/**
 * 给 /t3-preview 取一段真实会话（最近一次 + 尾部 40 条消息）。
 *
 * 为什么在服务端取：渲染层要用 `buildTranscriptTurns()`，而它在 `components/Transcript.tsx`
 * 里，那是 `"use client"` 模块 —— 服务端 import 拿到的只是 client reference，调不了。
 * 于是这里只把 messages 当纯 JSON 递过去，转换在客户端做。好处是 SSR 的 HTML 里
 * 直接就有真实行，curl 一眼能验证，不用开浏览器。
 */
export interface LiveTranscriptData {
  readonly sessionId: string;
  readonly title: string;
  /** 相对路径的解析基准：正文里的 `app/t3.css` 靠它才能落到绝对路径。 */
  readonly cwd: string | null;
  readonly messages: AgentMessage[];
}

// 40 条只够装一个回合（一个回合 = user + 若干 assistant/toolResult），
// 看不到「Worked for …」折叠，所以取 120 条。
const TAIL_MESSAGES = 120;

export async function loadLatestTranscript(): Promise<LiveTranscriptData | null> {
  const page = await listSessionsPage({ limit: 1 });
  const session = page.sessions[0];
  const sessionId = session?.id;
  if (!sessionId) return null;

  const filePath = await resolveSessionPath(sessionId);
  if (!filePath) return null;

  // 尾部窗口：读文件末几 MB，成本与会话总大小无关（同 /api/sessions/[id]?light=1）。
  const entries = await getSessionEntriesTailAsync(filePath, { maxEntries: 220 })
    .then((tail) => tail.entries)
    .catch(() => []);
  if (entries.length === 0) return null;

  const context = buildSessionContext(entries, getLeafId(entries));
  const messages = context.messages.slice(-TAIL_MESSAGES);

  return {
    sessionId,
    // 名字优先取列表索引里的（尾部窗口里通常没有 session 头，getSessionName 会落空）。
    title: session?.name ?? getSessionName(entries) ?? sessionId.slice(0, 8),
    cwd: session?.cwd ?? null,
    // 只递渲染用得上的字段：整条 entry 带分支/用量元数据，序列化到客户端纯属浪费。
    messages: messages as AgentMessage[],
  };
}
