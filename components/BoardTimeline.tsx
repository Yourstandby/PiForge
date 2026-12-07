"use client";

import { useEffect, useRef, useState } from "react";
import type { BoardEntry } from "@contract/domains/board";
import { avatarForId } from "@/lib/collab/model";
import { AgentAvatar } from "./collab/AgentAvatar";

/**
 * 协作黑板时间线（Agent rail 底部）。
 *
 * 为什么是轮询而不是 SSE：这块面板只显示最近几条，3 秒粒度足够看出「谁在改什么」，
 * 而 subagents 那条 SSE 是逐帧推送会话事件的高频通道，把低频的黑板混进去会让
 * renderer 每秒重渲染一次 Agent rail。等黑板真的变成高频（跨机器多人协作）再换。
 */
const KIND_COLOR: Record<string, string> = {
  claim: "#2F7A55",
  answer: "#2F7A55",
  question: "#9A6B1F",
  artifact: "#4B5563",
  note: "#6B7280",
};

const POLL_MS = 3_000;
/** 增量缓冲留几屏就够：黑板是只追加日志，长挂不回收会一直涨。 */
const MIN_BUFFER = 40;

export function BoardTimeline({ sessionId, limit = 8 }: { sessionId: string | null; limit?: number }) {
  const [entries, setEntries] = useState<BoardEntry[]>([]);
  const [head, setHead] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /**
   * 轮询游标：下一轮只取 seq > cursor 的记录。
   *
   * 原来每轮都整页重取（不带 since），如果两次轮询之间新增超过 limit 条，
   * 中间那些条目就永远进不了页面 —— 顺序对、最新也对，只是静默缺几条，
   * 是那种没人会怀疑面板的 bug。
   */
  const cursorRef = useRef(0);

  useEffect(() => {
    if (!sessionId) {
      setEntries([]);
      setHead(0);
      cursorRef.current = 0;
      setError(null);
      return;
    }
    let cancelled = false;
    const bufferMax = Math.max(limit * 4, MIN_BUFFER);
    cursorRef.current = 0;
    const load = async () => {
      try {
        const since = cursorRef.current;
        const query = `/api/board?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}${
          since > 0 ? `&since=${since}` : ""
        }`;
        const response = await fetch(query, { cache: "no-store" });
        const data = (await response.json()) as {
          head?: number;
          entries?: BoardEntry[];
          error?: string;
        };
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        if (cancelled) return;
        const incoming = data.entries ?? [];
        if (since === 0) {
          setEntries(incoming.slice(-bufferMax));
        } else if (incoming.length > 0) {
          setEntries((prev) => {
            const lastSeq = prev.length > 0 ? prev[prev.length - 1].seq : 0;
            const fresh = incoming.filter((entry) => entry.seq > lastSeq);
            if (fresh.length === 0) return prev;
            const merged = [...prev, ...fresh];
            return merged.length > bufferMax ? merged.slice(-bufferMax) : merged;
          });
        }
        /**
         * 游标推到「这一轮真正拿到手」的最大 seq，而不是 head：head 是黑板头部，
         * 返回条数被 limit 截断时直接跳到 head 会跳过中间那几条（漏条目）。
         * 落后者下一轮接着取，最多晚几秒，但一条都不会丢。
         */
        const lastSeq = incoming.length > 0 ? incoming[incoming.length - 1].seq : since;
        cursorRef.current = Math.max(since, lastSeq);
        setHead(data.head ?? cursorRef.current);
        setError(null);
      } catch (cause) {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, limit]);

  if (!sessionId) return null;

  // 只画尾部：黑板是日志，头部那些「谁先占了这块」的历史在面板里是噪声。
  const visible = entries.slice(-limit).reverse();

  return (
    <div className="border-t border-[#E5E7EB] px-3 py-2">
      <div className="flex items-center gap-2 text-[10px] text-[#9CA3AF]">
        <span className="font-medium text-[#6B7280]">Board</span>
        <span>head={head}</span>
        {error && <span className="ml-auto truncate text-[#B45309]">{error}</span>}
      </div>
      {visible.length === 0 ? (
        <p className="pt-1 text-[10px] leading-4 text-[#9CA3AF]">
          Nothing claimed yet. Agents post here before touching shared files.
        </p>
      ) : (
        <ul className="max-h-40 space-y-1 overflow-y-auto pt-1">
          {visible.map((entry) => (
            <li key={entry.seq} className="flex items-start gap-1.5 text-[10px] leading-4 text-[#4B5563]">
              {/*
               * 作者头像：和右栏节点卡（CollabBoard）、协作流共用同一张派生立绘
               * （avatarForId），否则同一个 agent 在两处换脸。
               * 状态点在这里关掉 —— 16px 的框里那个点是整行最亮的东西。
               */}
              <AgentAvatar
                id={entry.author.id}
                avatar={avatarForId(entry.author.id)}
                status="idle"
                size={16}
                dot={false}
              />
              <span className="min-w-0 flex-1">
                <span className="text-[#9CA3AF]">#{entry.seq}</span>{" "}
                <span className="font-medium" style={{ color: KIND_COLOR[entry.kind] ?? "#6B7280" }}>
                  [{entry.kind}]
                </span>{" "}
                <span className="text-[#6B7280]">
                  {entry.author.role}/{entry.author.name}
                </span>{" "}
                <span className="break-words">{entry.text}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
