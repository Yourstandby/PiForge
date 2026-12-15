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
  /** ?light=1 首屏是否还有更早历史；配合 prevCursor 调 /context?before=。 */
  hasMore?: boolean;
  prevCursor?: string | null;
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
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);

  // Latest-request-wins guard (M3): when sessions switch quickly, a stale
  // response must not overwrite newer state. The caller's `cancelled` flag
  // only guards its outer .then, not these setState calls.
  const loadReqIdRef = useRef(0);
  const loadContextReqIdRef = useRef(0);
  const loadEarlierReqIdRef = useRef(0);
  const loadingEarlierRef = useRef(false);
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
  const liveEntryIdsRef = useRef<Array<string | undefined>>(entryIds);
  liveEntryIdsRef.current = entryIds;
  const activeLeafIdRef = useRef<string | null>(activeLeafId);
  activeLeafIdRef.current = activeLeafId;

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
       * 打开/重载只取尾部窗口（?light=1，默认尾部 220 条），成本与文件总大小无关；
       * 更早历史由 /context?before= 上滚按需补，分支树由 /branches 按需取。
       */
      const firstOpen = !isNew && loadedSidRef.current !== sid;
      if (firstOpen) setBranches(null);
      const d = await fetchSession(sid, includeState, { light: true }) as SessionData & { agentState?: LoadedAgentState } | null;
      if (stale()) return null;
      if (d === null) {
        if (showLoading) {
          // 一次没取到不等于会话没了：换会话/真删除由调用方自己清空，
          // 这里清掉就是「历史凭空消失」，而且没有任何后续重载能救回来。
          setData(null);
          setActiveLeafId(null);
          setBranches(null);
          setHasMoreHistory(false);
          setHistoryCursor(null);
          setError(null);
        }
        return null;
      }
      const nextMessages = d.context.messages;
      const sameSession = loadedSidRef.current === sid;
      loadedSidRef.current = sid;
      /* 已上滚加载过的更早历史在下一次 light 重载里补回前缀，不让尾部窗口把它丢掉。 */
      let mergedMessages = nextMessages;
      let mergedEntryIds: Array<string | undefined> = d.context.entryIds ?? [];
      if (sameSession && nextMessages.length > 0 && mergedEntryIds[0]) {
        const prefixEnd = liveEntryIdsRef.current.indexOf(mergedEntryIds[0]);
        if (prefixEnd > 0) {
          mergedMessages = [...liveMessagesRef.current.slice(0, prefixEnd), ...nextMessages];
          mergedEntryIds = [...liveEntryIdsRef.current.slice(0, prefixEnd), ...(d.context.entryIds ?? [])];
        }
      }
      // 同一个会话、这次拿到空上下文、而界面本来有内容 → 典型的「宿主正在写盘」
      // 竞态。保留已有对话，别把整段历史抹成空白。
      const keepShown =
        sameSession && nextMessages.length === 0 && shownCountRef.current > 0;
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
      setHasMoreHistory(Boolean(d.hasMore));
      setHistoryCursor(d.prevCursor ?? null);
      if (!keepShown && !keepLiveTail) {
        setMessages(mergedMessages);
        setEntryIds(mergedEntryIds);
      }
      setError(null);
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
  }, [isNew]);

  const loadContext = useCallback(async (sid: string, leafId: string | null) => {
    const stale = latestRequestStale(loadContextReqIdRef);
    try {
      const d = await fetchContext(sid, leafId);
      if (stale()) return;
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setHasMoreHistory(false);
      setHistoryCursor(null);
    } catch (e) {
      if (stale()) return;
      console.error("Failed to load context:", e);
    }
  }, []);

  /** 上滚按需加载更早历史：/api/sessions/[id]/context?before=<cursor>，按页前插。 */
  const loadEarlier = useCallback(async (sid: string) => {
    if (loadingEarlierRef.current || !historyCursor) return;
    const stale = latestRequestStale(loadEarlierReqIdRef);
    loadingEarlierRef.current = true;
    try {
      const d = await fetchContext(sid, activeLeafIdRef.current, { before: historyCursor });
      if (stale() || loadedSidRef.current !== sid) return;
      setMessages((prev) => [...d.context.messages, ...prev]);
      setEntryIds((prev) => [...(d.context.entryIds ?? []), ...prev]);
      setHasMoreHistory(Boolean(d.hasMore));
      setHistoryCursor(d.prevCursor ?? null);
      if (d.tree) setData((prev) => (prev ? { ...prev, tree: d.tree! } : prev));
    } catch (e) {
      if (!stale()) console.error("Failed to load earlier history:", e);
    } finally {
      loadingEarlierRef.current = false;
    }
  }, [historyCursor]);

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
    hasMoreHistory,
    loadSession,
    loadContext,
    loadEarlier,
    loadBranches,
  };
}
