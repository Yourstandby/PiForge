"use client";

import { useEffect, useState } from "react";
import type { BoardEntry } from "@contract/domains/board";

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

export function BoardTimeline({ sessionId, limit = 8 }: { sessionId: string | null; limit?: number }) {
  const [entries, setEntries] = useState<BoardEntry[]>([]);
  const [head, setHead] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setEntries([]);
      setHead(0);
      setError(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(
          `/api/board?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`,
          { cache: "no-store" },
        );
        const data = (await response.json()) as {
          head?: number;
          entries?: BoardEntry[];
          error?: string;
        };
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        if (cancelled) return;
        setEntries(data.entries ?? []);
        setHead(data.head ?? 0);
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
            <li key={entry.seq} className="text-[10px] leading-4 text-[#4B5563]">
              <span className="text-[#9CA3AF]">#{entry.seq}</span>{" "}
              <span className="font-medium" style={{ color: KIND_COLOR[entry.kind] ?? "#6B7280" }}>
                [{entry.kind}]
              </span>{" "}
              <span className="text-[#6B7280]">
                {entry.author.role}/{entry.author.name}
              </span>{" "}
              <span className="break-words">{entry.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
