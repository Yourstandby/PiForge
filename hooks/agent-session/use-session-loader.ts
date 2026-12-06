"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentMessage, SessionTreeNode } from "../../lib/types";
import type { SessionBranches } from "@contract/domains/sessions";
import type { FollowUpQueueSnapshot } from "../../lib/follow-up-queue";
import type { ContextBudget } from "../../lib/pi-types";
import type { SessionStats } from "./session-stats.ts";
import { fetchSession, fetchContext, fetchBranches } from "./session-loader-api.ts";
import { isTranscriptPrefix } from "./transcript-prefix.ts";

/** Latest-request-wins guard: stale() goes true once a newer call bumps the ref. */
export function latestRequestStale(ref: { current: number }): () => boolean {
  const reqId = ++ref.current;
  return () => reqId !== ref.current;
}

export interface SessionData {
  sessionId: string;
  filePath: string;
  tree: SessionTreeNode[];
  leafId: string | null;
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
  };
}

export interface LoadedAgentState {
  running: boolean;
  state?: {
    isStreaming?: boolean;
    isCompacting?: boolean;
    contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
    contextBudget?: ContextBudget | null;
    sessionStats?: SessionStats | null;
    systemPrompt?: string;
    thinkingLevel?: string;
    followUpQueue?: FollowUpQueueSnapshot;
  };
}

export interface LoadedSessionState {
  agentState: LoadedAgentState | null;
  contextThinkingLevel?: string;
}

export interface SessionLoadOptions {
  /**
   * 「事件流刚追加的那一截」优先于磁盘快照。
   *
   * agent_end 一到就重载，而宿主恰好在这一刻才把**排队**的消息派发出去：磁盘快照
   * 里还没有这条 user 消息，SSE 回显却已经到了。按快照覆盖就会把屏幕上刚出现的
   * 「你」抹掉，直到下一轮结束才补回来 —— 现象就是「排队的消息进了对话却迟迟不显示」。
   * 只有 agent_end 重载开这个口子；压缩 / 切分支这些「本来就会变短」的路径不传。
   */
  keepLiveTail?: boolean;
}

export function useSessionLoader(isNew: boolean) {
  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [entryIds, setEntryIds] = useState<Array<string | undefined>>([]);
  const [branches, setBranches] = useState<SessionBranches | null>(null);

  // Latest-request-wins guard (M3): when sessions switch quickly, a stale
  // response must not overwrite newer state. The caller's `cancelled` flag
  // only guards its outer .then, not these setState calls.
  const loadReqIdRef = useRef(0);
  const loadContextReqIdRef = useRef(0);
  const branchReqIdRef = useRef(0);
  /**
   * 上一次成功上屏的会话 id + 当前对话条数。
   *
   * 用来区分「换了一个会话」和「同一个会话重新取了一次」：运行中的回合会反复打断
   * 重取（工具轮次抖动、宿主正在追加写盘），这时候一次返回空上下文**不等于**对话
   * 没了 —— 抹掉之后本轮结束前没有任何重载路径，界面就只剩一句「正在思考…」。
   */
  const loadedSidRef = useRef<string | null>(null);
  const shownCountRef = useRef(0);
  useEffect(() => {
    shownCountRef.current = messages.length;
  }, [messages.length]);
  /**
   * 同步镜像：重载回来时要读**此刻**屏幕上的对话，而不是上一次 effect 时的长度。
   * SSE 追加和重载响应之间的先后完全由网络决定，慢一拍就会把新消息判成「没长出来」。
   */
  const liveMessagesRef = useRef<AgentMessage[]>(messages);
  liveMessagesRef.current = messages;

  const loadBranches = useCallback(async (sid: string, filePath?: string | null) => {
    const requestId = ++branchReqIdRef.current;
    try {
      const next = await fetchBranches(sid, filePath);
      // A newer session load wins; never show another session's branches.
      if (requestId !== branchReqIdRef.current) return null;
      setBranches(next);
      return next;
    } catch {
      // Branch switchers are optional chrome; keep the current tree on failure.
      return null;
    }
  }, []);

  const loadSession = useCallback(async (
    sid: string,
    showLoading = false,
    includeState = false,
    options: SessionLoadOptions = {}
  ): Promise<LoadedSessionState | null> => {
    const stale = latestRequestStale(loadReqIdRef);
    try {
      if (showLoading) setLoading(true);
      /**
       * 首开：先拿尾部窗口上屏（只读文件尾 ≤2MB，成本与文件大小无关），
       * 再把全量补齐。全量返回时如果界面比首屏又多出了消息（用户刚发/事件追加），
       * 就不覆盖，避免把正在看的内容抹回旧快照。
       */
      const firstOpen = !isNew && loadedSidRef.current !== sid;
      let firstPaintCount: number | null = null;
      if (firstOpen) {
        const head = await fetchSession(sid, includeState, { light: true, tail: 200 }) as
          | (SessionData & { agentState?: LoadedAgentState })
          | null;
        if (stale()) return null;
        if (head) {
          loadedSidRef.current = sid;
          firstPaintCount = head.context.messages.length;
          setData(head);
          setActiveLeafId(head.leafId);
          setMessages(head.context.messages);
          setEntryIds(head.context.entryIds ?? []);
          setError(null);
          /* 内容已经上屏就撤掉「加载会话…」遮罩：不能等全量解析完，否则首屏白等。 */
          setLoading(false);
        }
      }
      const d = await fetchSession(sid, includeState) as SessionData & { agentState?: LoadedAgentState } | null;
      if (stale()) return null;
      if (d === null) {
        if (showLoading) {
          // 一次没取到不等于会话没了：换会话/真删除由调用方自己清空，
          // 这里清掉就是「历史凭空消失」，而且没有任何后续重载能救回来。
          setData(null);
          setActiveLeafId(null);
          setBranches(null);
          setError(null);
        }
        return null;
      }
      const nextMessages = d.context.messages;
      const sameSession = loadedSidRef.current === sid;
      loadedSidRef.current = sid;
      // 同一个会话、这次拿到空上下文、而界面本来有内容 → 典型的「宿主正在写盘」
      // 竞态。保留已有对话，别把整段历史抹成空白。
      const keepShown =
        sameSession && nextMessages.length === 0 && shownCountRef.current > 0;
      /* 首屏之后界面又长出新消息（用户刚发 / 事件追加）且全量还没追上 → 先别覆盖。 */
      const grewAfterFirstPaint =
        firstPaintCount !== null && shownCountRef.current > firstPaintCount && nextMessages.length < shownCountRef.current;
      /**
       * 快照只是「屏幕上这段对话的旧前缀」→ 这是一次读盘早于写盘的旧账。
       * 保留屏幕上的内容（磁盘那次没读到的新尾巴），下一个 agent_end 重载再补齐
       * entryIds。判定要求前缀逐条对上：真被压缩/换分支时前缀对不上，照旧以磁盘为准。
       */
      const liveTail = liveMessagesRef.current;
      const keepLiveTail =
        options.keepLiveTail === true &&
        sameSession &&
        liveTail.length > nextMessages.length &&
        isTranscriptPrefix(liveTail, nextMessages);
      setData(d);
      setActiveLeafId(d.leafId);
      if (!keepShown && !grewAfterFirstPaint && !keepLiveTail) {
        setMessages(nextMessages);
        setEntryIds(d.context.entryIds ?? []);
      }
      setError(null);
      // Fire-and-forget: the tree powers the inline 1/2 switchers.
      void loadBranches(sid, d.filePath);
      return { agentState: d.agentState ?? null, contextThinkingLevel: d.context.thinkingLevel };
    } catch (e) {
      if (stale()) return null;
      setError(String(e));
      return null;
    } finally {
      // Reset loading when the latest request settles (stale showLoading
      // requests may be superseded by a later showLoading=false request that
      // never set loading true — skipping the reset here would wedge it).
      if (!stale()) setLoading(false);
    }
  }, [isNew, loadBranches]);

  const loadContext = useCallback(async (sid: string, leafId: string | null) => {
    const stale = latestRequestStale(loadContextReqIdRef);
    try {
      const d = await fetchContext(sid, leafId);
      if (stale()) return;
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
    } catch (e) {
      if (stale()) return;
      console.error("Failed to load context:", e);
    }
  }, []);

  return {
    data,
    setData,
    loading,
    error,
    activeLeafId,
    setActiveLeafId,
    messages,
    setMessages,
    entryIds,
    setEntryIds,
    branches,
    setBranches,
    loadSession,
    loadContext,
    loadBranches,
  };
}
