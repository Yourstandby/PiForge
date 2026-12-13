"use client";

import { ArrowDownIcon, ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { AttachedImage } from "@/components/chat-input/types";
import { buildTranscriptTurns } from "@/components/Transcript";
import type { AgentMessage } from "@/lib/types";
import { toT3TimelineRows } from "@/lib/t3/adapter";
import { foldSettledTurns } from "@/lib/t3/turn-fold";
import { findRowMatches } from "@/lib/t3/search";

import { T3Composer } from "../chat/T3Composer";
import { T3Timeline } from "../chat/T3Timeline";

/**
 * T3 内核下的会话视图：时间线 + composer。
 *
 * 数据来源和 PiForge 内核**完全一样**（同一份 `messages`），只是换了渲染与组装方式：
 *   messages → buildTranscriptTurns() → toT3TimelineRows() → <T3Timeline>
 * 所以两套内核可以随时来回切，会话文件、流式事件、发送链路都不受影响。
 *
 * 滚动策略（T3 的 `useTimelineFollow` 的最小版）：贴底时自动跟随新内容，
 * 用户往上翻就停住，并给一个「回到最新」按钮 —— 不做的话长会话里流式输出会把人顶走。
 */
const STICK_THRESHOLD_PX = 48;

export function T3SessionView({
  messages,
  streaming,
  agentRunning,
  draft,
  onDraftChange,
  onSend,
  images,
  onImagesChange,
  composerFooter,
  onStop,
  disabled,
  placeholder,
  liveToolOutput,
  entryIds,
  onFork,
  cwd,
  onOpenFile,
  pendingLabel,
}: {
  messages: AgentMessage[];
  /** 正在流式写入的那条 assistant 消息（未落库）；空则无。 */
  streaming: AgentMessage | null;
  agentRunning: boolean;
  draft: string;
  onDraftChange: (next: string) => void;
  onSend: (text: string, images: AttachedImage[]) => void;
  /** 附件状态放调用方：切内核、切标签都不该丢已经贴好的图。 */
  images?: AttachedImage[];
  onImagesChange?: (next: AttachedImage[]) => void;
  /** 控件栏左侧附加项（模型选择器等）。 */
  composerFooter?: ReactNode;
  onStop: () => void;
  disabled?: boolean;
  placeholder?: string;
  liveToolOutput?: Record<string, string>;
  /** 与 messages 平行：分支要用它换会话 entryId。 */
  entryIds?: ReadonlyArray<string | undefined>;
  onFork?: (entryId: string) => void;
  /** 相对路径解析基准与打开回调：正文里的文件引用 chip 靠这两个。 */
  cwd?: string | null;
  onOpenFile?: (filePath: string, fileName: string, line?: number) => void;
  pendingLabel?: string | null;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(true);
  /** 会话内查找：Ctrl/Cmd+F 打开，回车往下跳。 */
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);

  const rows = useMemo(() => {
    // 流式那条还没进 messages：把它一起转，否则「正在说话」时画面是空的。
    const source = streaming ? [...messages, streaming] : messages;
    // 落定的回合收成一条 "Worked for …"（T3 的 turn-fold）；正在跑的回合保持逐条。
    return foldSettledTurns(toT3TimelineRows(buildTranscriptTurns(source)), { agentRunning });
  }, [messages, streaming, agentRunning]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior });
    setStuck(true);
  }, []);

  // 内容变了：贴底才跟，翻上去就不打扰（和 T3 一样，只有显式点按钮才回底）。
  useEffect(() => {
    if (!stuck) return;
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [rows, stuck]);

  const matches = useMemo(() => findRowMatches(rows, query), [rows, query]);

  const jumpTo = useCallback((index: number) => {
    const node = scrollRef.current;
    const id = matches[index];
    if (!node || !id) return;
    const target = node.querySelector(`[data-t3-row="${CSS.escape(id)}"]`);
    target?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [matches]);

  // Ctrl/Cmd+F：在会话里找，而不是让浏览器找整个页面（DOM 里还有侧栏和面板）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
      } else if (event.key === "Escape" && findOpen) {
        setFindOpen(false);
        setQuery("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [findOpen]);

  const copy = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {
      /* 剪贴板不可用（非安全上下文）就别装作复制成功。 */
    });
  }, []);

  const fork = onFork
    ? (messageIndex: number) => {
        const entryId = entryIds?.[messageIndex];
        if (entryId) onFork(entryId);
      }
    : undefined;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {findOpen ? (
        <div className="mx-4 mt-2 flex items-center gap-2 rounded-lg border border-border bg-popover px-2 py-1 shadow-composer">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setMatchIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              const next = event.shiftKey
                ? (matchIndex - 1 + matches.length) % Math.max(1, matches.length)
                : (matchIndex + 1) % Math.max(1, matches.length);
              setMatchIndex(next);
              jumpTo(next);
            }}
            placeholder="在会话里查找"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-placeholder"
          />
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
            {matches.length > 0 ? `${matchIndex + 1}/${matches.length}` : "0/0"}
          </span>
          <button
            type="button"
            aria-label="上一个"
            disabled={matches.length === 0}
            onClick={() => {
              const next = (matchIndex - 1 + matches.length) % Math.max(1, matches.length);
              setMatchIndex(next);
              jumpTo(next);
            }}
            className="text-muted-foreground disabled:opacity-40 hover:text-foreground"
          >
            <ChevronUpIcon className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="下一个"
            disabled={matches.length === 0}
            onClick={() => {
              const next = (matchIndex + 1) % Math.max(1, matches.length);
              setMatchIndex(next);
              jumpTo(next);
            }}
            className="text-muted-foreground disabled:opacity-40 hover:text-foreground"
          >
            <ChevronDownIcon className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="关闭查找"
            onClick={() => {
              setFindOpen(false);
              setQuery("");
            }}
            className="text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        onScroll={(event) => {
          const node = event.currentTarget;
          setStuck(node.scrollHeight - node.scrollTop - node.clientHeight < STICK_THRESHOLD_PX);
        }}
        className="scrollbar-ghost min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
      >
        <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-3 px-4 py-6">
          <T3Timeline
            rows={rows}
            agentRunning={agentRunning}
            {...(liveToolOutput ? { liveToolOutput } : {})}
            onCopy={copy}
            {...(fork ? { onFork: fork } : {})}
            {...(cwd ? { cwd } : {})}
            {...(onOpenFile ? { onOpenFile } : {})}
            {...(pendingLabel ? { pendingLabel } : {})}
          />
        </div>
      </div>

      {!stuck ? (
        <button
          type="button"
          onClick={() => scrollToBottom("smooth")}
          aria-label="回到最新"
          className="absolute right-6 bottom-40 z-20 flex size-8 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground shadow-composer hover:text-foreground"
        >
          <ArrowDownIcon className="size-4" />
        </button>
      ) : null}

      {/* 空会话：composer 居中当开场白（T3 的 draft hero），而不是贴着底边留一大片空 */}
      <div className={rows.length === 0 ? "flex flex-1 items-center px-4 pb-24" : "shrink-0 px-4 pb-4"}>
        <div className={rows.length === 0 ? "w-full" : "w-full"}>
          {rows.length === 0 ? (
            <p className="mb-4 text-center text-sm text-muted-foreground">
              问点什么，或者贴张图给它看。
            </p>
          ) : null}
          <T3Composer
            value={draft}
            onChange={onDraftChange}
            onSubmit={onSend}
            onStop={onStop}
            streaming={agentRunning}
            disabled={disabled}
            {...(images ? { images } : {})}
            {...(onImagesChange ? { onImagesChange } : {})}
            {...(composerFooter ? { footer: composerFooter } : {})}
            {...(placeholder ? { placeholder } : {})}
          />
        </div>
      </div>
    </div>
  );
}
