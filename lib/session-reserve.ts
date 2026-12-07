"use client";

/**
 * 新标签页的「占位会话」。
 *
 * 协作界面上的一切（黑板、board 事件流、派活回报）都按 sessionId 索引，而新标签
 * 在第一条消息之前根本没有 id —— 以前只能干等首条 prompt 由 POST /api/agent/new
 * 顺手建会话。这里把 id 提前：切到协作时先向 host 要一个空会话
 * （RPC `session.reserve`，只建会话不派发 prompt），拿到 id 后按普通会话走，
 * 下游不需要再区分「有没有会话」。
 *
 * 冷启动依旧存在（SDK 加载 + 扩展 reload + MCP 握手），但从「用户点了发送之后
 * 无声等待」变成「切协作那一刻就开始，并且有等待态可画」。
 */
import type { SessionInfo } from "@/lib/types";

export interface ReservedSession {
  sessionId: string;
  cwd: string;
  /** 空会话的 jsonl 路径；有了它才能拼出完整的 SessionInfo。 */
  sessionFile: string | null;
}

/** 同一次切换里连点两下不重复冷启动。 */
const inflight = new Map<string, Promise<ReservedSession>>();

export async function reserveSession(
  cwd: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ReservedSession> {
  const pending = inflight.get(cwd);
  if (pending) return pending;
  const task = (async () => {
    const res = await fetchImpl("/api/session/reserve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`reserve failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
    const data = (await res.json()) as {
      sessionId?: string;
      cwd?: string;
      sessionFile?: string | null;
    };
    if (!data.sessionId) throw new Error("reserve returned no session id");
    return { sessionId: data.sessionId, cwd: data.cwd ?? cwd, sessionFile: data.sessionFile ?? null };
  })();
  inflight.set(cwd, task);
  try {
    return await task;
  } finally {
    inflight.delete(cwd);
  }
}

/** 把预留会话拼成 SessionInfo：标签页只认这一个类型。 */
export function reservedSessionInfo(reserved: ReservedSession, now = new Date()): SessionInfo {
  const stamp = now.toISOString();
  return {
    path: reserved.sessionFile ?? "",
    id: reserved.sessionId,
    cwd: reserved.cwd,
    created: stamp,
    modified: stamp,
    messageCount: 0,
    firstMessage: "",
    runtime: "pi",
  };
}

/**
 * 放掉一个还没说过话的预留会话。
 *
 * 只删真正空的：用户切回单 Agent 之后往往过一会儿才发消息，那条消息会走
 * /api/agent/[id] 落到这个会话上 —— 说过话就留着，别把人家的第一条消息删了。
 */
export async function releaseReservedSession(
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`/api/sessions?limit=20&keep=${encodeURIComponent(sessionId)}`);
    if (!res.ok) return false;
    const page = (await res.json()) as { sessions?: SessionInfo[] };
    const info = page.sessions?.find((item) => item.id === sessionId);
    if (info && info.messageCount > 0) return false;
  } catch {
    return false;
  }
  try {
    const res = await fetchImpl(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    return res.ok;
  } catch {
    return false;
  }
}
