"use client";

import {
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleXIcon,
  CopyIcon,
  GitForkIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { createElement, useEffect, useMemo, useRef, useState } from "react";

import { MarkdownBody } from "@/components/MarkdownBody";
import { T3CodeBlock } from "@/components/markdown/t3/T3CodeBlock";
import { resolveFileRef } from "@/lib/t3/file-ref";
import { FileRefChip, FileRefLink } from "./FileRefChip";
import type { Components } from "react-markdown";
import { cn } from "@/lib/t3/cn";
import { formatDuration } from "@/lib/t3/format-duration";
import { toolIcon } from "@/lib/t3/tool-icons";
import type { T3TimelineRow, T3WorkEntry } from "@/lib/t3/adapter";
import { isTurnFoldRow, isWorkingRow, type T3FoldableRow } from "@/lib/t3/turn-fold";

import { T3ToolBody } from "./T3ToolBody";
import { ThinkingIcon } from "./ThinkingIcon";
import { WorkLogBlock, WorkLogList, WorkLogRow } from "./WorkLog";

/**
 * T3 时间线的行组件（重写版，不是从 T3 拷的）。
 *
 * 取的是 T3 的**行为**，不是它的文件：用户气泡右对齐、工具行默认全部展开、
 * 点行看细节、行尾有耗时与时间戳、助手消息悬浮出操作条。
 * T3 的原件（`TimelineUserMessageRow` 1452 行、`TimelineWorkGroupRows` 700+ 行）
 * 绑着 client-runtime / contracts / LegendList，搬过来等于搬半个运行时。
 */

/** 把 `<pre><code>` 里的文本与语言抠出来，交给 T3 的代码块外壳。 */
function readFence(children: React.ReactNode): { code: string; language?: string } {
  const flat = (node: React.ReactNode): string => {
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(flat).join("");
    if (node && typeof node === "object" && "props" in node) {
      const props = (node as { props?: { children?: React.ReactNode } }).props;
      return flat(props?.children);
    }
    return "";
  };
  const codeNode = Array.isArray(children) ? children[0] : children;
  const className =
    codeNode && typeof codeNode === "object" && "props" in codeNode
      ? ((codeNode as { props?: { className?: string } }).props?.className ?? "")
      : "";
  const language = /language-([\w-]+)/u.exec(className)?.[1];
  return { code: flat(children).replace(/\n$/u, ""), ...(language ? { language } : {}) };
}

/** 行尾时间：只给时:分，秒和日期在小窗口里没有意义。 */
function formatClock(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export interface T3TimelineActions {
  /** 复制这条回复的原文。 */
  onCopy?: (text: string) => void;
  /** 从这个回合分叉；`entryId` 由调用方按 messageIndex 换出来。 */
  onFork?: (messageIndex: number) => void;
  /** 运行中工具的实时输出，键是 toolCallId。 */
  liveToolOutput?: Record<string, string>;
  /** 相对路径的解析基准；正文里的 `app/t3.css` 靠它变成可点开的 chip。 */
  cwd?: string | null;
  /** 打开文件（和文件树、侧栏点开同一条路径）。 */
  onOpenFile?: (filePath: string, fileName: string, line?: number) => void;
}

/** 用户消息：右对齐气泡，没有「你」这种角色标题。 */
export function TimelineUserMessageRow({
  row,
}: {
  row: Extract<T3TimelineRow, { kind: "user" }>;
}) {
  const clock = formatClock(row.createdAt);
  return (
    <div className="flex flex-col items-end gap-1">
      <div
        className={cn(
          "max-w-[85%] min-w-0 rounded-xl px-3 py-2 text-sm leading-6",
          row.systemNote ? "bg-muted text-muted-foreground" : "bg-message text-message-foreground",
        )}
      >
        {row.text ? <p className="whitespace-pre-wrap break-words">{row.text}</p> : null}
        {row.images.length > 0 ? (
          <div className={cn("flex flex-wrap gap-2", row.text ? "mt-2" : undefined)}>
            {row.images.map((src) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={src}
                src={src}
                alt=""
                loading="lazy"
                decoding="async"
                className="max-h-48 rounded-lg"
              />
            ))}
          </div>
        ) : null}
      </div>
      {clock ? <span className="text-2xs text-muted-foreground tabular-nums">{clock}</span> : null}
    </div>
  );
}

/** 助手正文：PiForge 的 markdown 管线 + `.markdown-body` 排版，行尾悬浮操作条。 */
export function TimelineAssistantRow({
  row,
  onCopy,
  onFork,
  cwd,
  onOpenFile,
}: {
  row: Extract<T3TimelineRow, { kind: "assistant" }>;
} & Omit<T3TimelineActions, "liveToolOutput">) {
  const clock = formatClock(row.createdAt);
  const markdownComponents = useMemo(
    () => buildMarkdownComponents(cwd, onOpenFile),
    [cwd, onOpenFile],
  );
  return (
    <div className="group/assistant relative min-w-0 text-sm leading-6 text-foreground">
      {/* 必须套 .t3-markdown：MarkdownBody 只接管 blockquote / table，其余标签吃
          Tailwind preflight（margin 全被清 0）。这层的排版规则来自 T3 自己的
          `.chat-markdown`（见 app/t3.css，由生成脚本抽取）—— 标题字号、段距、
          行内代码 chip、表格细线与 PiForge 的 `.markdown-body` 不是一套。 */}
      <div className="t3-markdown min-w-0">
        {row.text ? (
          <MarkdownBody text={row.text} components={markdownComponents} />
        ) : null}
        {row.images.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {row.images.map((src) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img key={src} src={src} alt="" loading="lazy" className="max-h-48 rounded-lg" />
            ))}
          </div>
        ) : null}
      </div>
      <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/assistant:opacity-100 focus-within:opacity-100">
        {row.text && onCopy ? (
          <button
            type="button"
            onClick={() => onCopy(row.text)}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <CopyIcon className="size-3" />
            复制
          </button>
        ) : null}
        {onFork ? (
          <button
            type="button"
            onClick={() => onFork(row.messageIndex)}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <GitForkIcon className="size-3" />
            分支
          </button>
        ) : null}
        {clock ? (
          <span className="text-2xs text-muted-foreground tabular-nums">{clock}</span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 代码围栏交给 T3 的代码块外壳（语言标签 + 复制 + 换行，和 PiForge 主对话同一个组件，
 * Transcript 那边也走它）。行内 code 不用管：`.t3-markdown :not(pre) > code` 已经是 chip。
 */
/**
 * 行内代码 → 文件 chip，链接 → 文件 chip / 外链。
 * 用 memo 生成一次：每次渲染都新建 components 对象会让 MarkdownBody 的 useMemo 全部失效。
 */
function buildMarkdownComponents(
  cwd: string | null | undefined,
  onOpenFile?: (filePath: string, fileName: string, line?: number) => void,
): Partial<Components> {
  const fileProps = { ...(cwd ? { cwd } : {}), ...(onOpenFile ? { onOpenFile } : {}) };
  return {
    pre: ({ children }) => {
      const { code, language } = readFence(children);
      if (code.trim().length === 0) return <pre>{children}</pre>;
      return <T3CodeBlock code={code} language={language ?? "text"} />;
    },
    code: ({ className, children }) => {
      // 围栏代码由上面的 `pre` 接管；这里只管行内代码。
      if (className?.includes("language-")) return <code className={className}>{children}</code>;
      const text = typeof children === "string" ? children : null;
      // 必须先解析再决定：直接 `<FileRefChip/>` 判真会让非文件的代码整体消失。
      if (text && resolveFileRef(text, cwd)) return <FileRefChip text={text} {...fileProps} />;
      return <code>{children}</code>;
    },
    a: ({ href, children }) => (
      <FileRefLink href={href} {...fileProps}>
        {children}
      </FileRefLink>
    ),
  };
}

function WorkEntryIcon({ entry }: { entry: T3WorkEntry }) {
  const className = "size-4 shrink-0";
  // 思考段有专门的图标：手写 SVG（见 ThinkingIcon），跑动中内圈会转。
  if (entry.kind === "thought") {
    return <ThinkingIcon size={16} className="text-icon-muted" active={entry.status !== "done"} />;
  }
  if (entry.status === "running")
    return <LoaderCircleIcon className={cn(className, "animate-spin text-info-foreground")} />;
  if (entry.status === "failed")
    return <CircleXIcon className={cn(className, "text-destructive")} />;
  // createElement 而不是 `const Icon = …`：后者会被 react-compiler 判成
  // 「渲染期创建组件」，每次渲染都等于换一个组件类型，状态与 key 全部重置。
  return createElement(toolIcon(entry.label), { className });
}

/**
 * 一个工具/思考条目：一行摘要，点开看全文。
 * 收起时一行；**点击整行**展开（不是跳出去看）；展开体见 `T3ToolBody`。
 */
function WorkEntryRow({ entry, live }: { entry: T3WorkEntry; live?: string }) {
  const [open, setOpen] = useState(false);
  const duration = entry.durationMs === undefined ? null : formatDuration(entry.durationMs);
  const hasBody = Boolean(entry.text || entry.input || entry.output || live);

  return (
    <WorkLogRow
      role="button"
      tabIndex={0}
      onClick={() => setOpen((current) => !current)}
      onKeyDown={(event) => {
        // 整行是可点区域，键盘也得能开合（T3 的行同样是 button 语义）。
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          setOpen((current) => !current);
        }
      }}
      aria-expanded={open}
      icon={<WorkEntryIcon entry={entry} />}
      label={
        <span className="truncate">
          <span className="text-foreground">
            {entry.kind === "thought" ? "思考" : (entry.label ?? "工具")}
          </span>
          {entry.detail ? <span className="text-muted-foreground"> · {entry.detail}</span> : null}
        </span>
      }
      trailing={
        <span className="flex shrink-0 items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          {duration ? <span>{duration}</span> : null}
          {entry.status === "done" ? <CheckIcon className="size-3.5" /> : null}
          {hasBody ? (
            <ChevronRightIcon
              className={cn("size-3.5 transition-transform", open && "rotate-90")}
            />
          ) : null}
        </span>
      }
    >
      {open ? <T3ToolBody entry={entry} {...(live === undefined ? {} : { live })} /> : null}
    </WorkLogRow>
  );
}

/**
 * 工具活动分组：一行一个工具，点行展开细节。
 *
 * 注意这里**没有** "Worked for …" 标题 —— T3 那个标题是**回合折叠**
 * （`turn-fold`，见 lib/t3/turn-fold.ts 与下面的 `TimelineTurnFoldRow`），
 * 一个回合一条，不是每个工具分组一条。这一版之前就栽在这儿：41 条 "Worked for 21s"。
 */
export function TimelineWorkGroupRows({
  row,
  liveToolOutput,
}: {
  row: Extract<T3TimelineRow, { kind: "work" }>;
} & Pick<T3TimelineActions, "liveToolOutput">) {
  return (
    <WorkLogBlock>
      <WorkLogList>
        {row.entries.map((entry) => (
          <WorkEntryRow
            key={entry.id}
            entry={entry}
            {...(liveToolOutput?.[entry.id] === undefined
              ? {}
              : { live: liveToolOutput[entry.id] })}
          />
        ))}
      </WorkLogList>
    </WorkLogBlock>
  );
}

/**
 * 跑动中的状态行（T3 的 `WorkingTimelineRow`）。
 *
 * 结构照抄：`border-b border-border/60 pb-2 pt-1` + `flex h-6 … text-sm text-muted-foreground
 * tabular-nums`。跑完这条会被 `turn-fold`（"Worked for 45s"）取代。
 *
 * 计时器**不触发 React 重渲染**：T3 用 `tickTextContent` 直接写 textContent，
 * 这里用同一个套路（每 250ms 写一次），否则一秒钟重渲染整个时间线一次。
 */
function WorkingTimer({ createdAt }: { createdAt?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const startedAt = createdAt ?? Date.now();
    const write = () => {
      const node = ref.current;
      if (node) node.textContent = formatDuration(Math.max(0, Date.now() - startedAt));
    };
    write();
    const timer = window.setInterval(write, 250);
    return () => window.clearInterval(timer);
  }, [createdAt]);
  return <span ref={ref} className="tabular-nums" />;
}

function TimelineWorkingRow({ row }: { row: Extract<T3FoldableRow, { kind: "working" }> }) {
  return (
    <div className="border-b border-border/60 pt-1 pb-2">
      <div className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
        {row.createdAt !== undefined ? (
          <span className="shrink-0 overflow-hidden whitespace-nowrap">
            Working for <WorkingTimer createdAt={row.createdAt} />
          </span>
        ) : (
          <span className="shrink-0 whitespace-nowrap">Working…</span>
        )}
      </div>
    </div>
  );
}

/**
 * 回合折叠标题（T3 的 `TurnFoldTimelineRow`，结构与类名原样）。
 *
 * 它是一条**回合级**的行：收起时下面那一堆中间叙述/思考/工具都不渲染，
 * 只留 `label` + 右侧时间 + 下面的分隔线；点开才把 `folded` 铺出来。
 * 默认收起（T3 的 `expanded = expandedRunIds.has(runId)`，没记录就是 false）。
 */
function TimelineTurnFoldRow({
  row,
  expanded,
  onToggle,
  children,
}: {
  row: Extract<T3FoldableRow, { kind: "turn-fold" }>;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  const clock = formatClock(row.createdAt);
  return (
    <div className="min-w-0">
      <div className="border-b border-border/60 pt-1 pb-2 pe-0.5">
        <div className="relative flex items-center gap-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex cursor-pointer items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset"
          >
            <span>{row.label}</span>
            {expanded ? (
              <ChevronDownIcon className="size-3.5" />
            ) : (
              <ChevronRightIcon className="size-3.5" />
            )}
          </button>
          {clock ? (
            <span className="ms-auto text-2xs text-muted-foreground tabular-nums">{clock}</span>
          ) : null}
        </div>
      </div>
      {expanded ? <div className="flex flex-col gap-3 pt-3">{children}</div> : null}
    </div>
  );
}

/** 引擎在等一个扩展/审批请求答复：说清楚，别让人对着静止的画面等。 */
function TimelinePendingRow({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
      <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin" />
      {label}
    </div>
  );
}

/**
 * 完整时间线：`lib/t3/adapter.ts` 的产物直接喂进来。
 * 滚动容器、粘底跟随在 `T3SessionView`；这里只管把行画对。
 */
/**
 * 一次挂多少行。
 *
 * 这不是真虚拟化（那要 @legendapp/list），是「窗口 + 手动扩容」：
 * 只挂最近 WINDOW 行，上面给一个「加载更早」。几千条会话的初始渲染因此和几百条一样快，
 * 而滚动位置、行内展开状态都不需要交给第三方列表去管。
 * shortcut: 一次扩容 60 行；行数上万时会退化成滚不完，那时候再上真虚拟化。
 */
const WINDOW_ROWS = 60;
const WINDOW_STEP = 60;

export function T3Timeline({
  rows,
  agentRunning = false,
  liveToolOutput,
  onCopy,
  onFork,
  cwd,
  onOpenFile,
  pendingLabel,
}: {
  rows: readonly T3FoldableRow[];
} & T3TimelineActions & { agentRunning?: boolean; pendingLabel?: string | null }) {
  const [limit, setLimit] = useState(WINDOW_ROWS);
  /** 展开过的折叠（T3 是 expandedRunIds；这里记折叠行 id 就够）。 */
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(() => new Set());
  const hidden = Math.max(0, rows.length - limit);
  const visible = hidden > 0 ? rows.slice(hidden) : rows;

  const renderRow = (row: T3TimelineRow) =>
    row.kind === "user" ? (
      <TimelineUserMessageRow row={row} />
    ) : row.kind === "assistant" ? (
      <TimelineAssistantRow
        row={row}
        {...(onCopy ? { onCopy } : {})}
        {...(onFork ? { onFork } : {})}
        {...(cwd ? { cwd } : {})}
        {...(onOpenFile ? { onOpenFile } : {})}
      />
    ) : (
      <TimelineWorkGroupRows row={row} {...(liveToolOutput ? { liveToolOutput } : {})} />
    );

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {hidden > 0 ? (
        <button
          type="button"
          onClick={() => setLimit((current) => current + WINDOW_STEP)}
          className="self-center rounded-full border border-border bg-popover px-3 py-1 text-2xs text-muted-foreground hover:text-foreground"
        >
          加载更早（还有 {hidden} 行）
        </button>
      ) : null}
      {visible.map((row) => (
        // data-t3-row：查找条靠它 scrollIntoView，也方便外部按行定位。
        <div key={row.id} data-t3-row={row.id} data-t3-kind={row.kind} className="min-w-0">
          {isWorkingRow(row) ? (
            <TimelineWorkingRow row={row} />
          ) : isTurnFoldRow(row) ? (
            <TimelineTurnFoldRow
              row={row}
              expanded={expandedFolds.has(row.id)}
              onToggle={() =>
                setExpandedFolds((current) => {
                  const next = new Set(current);
                  if (next.has(row.id)) next.delete(row.id);
                  else next.add(row.id);
                  return next;
                })
              }
            >
              {row.folded.map((foldedRow) => (
                <div key={foldedRow.id} data-t3-row={foldedRow.id} data-t3-kind={foldedRow.kind}>
                  {renderRow(foldedRow)}
                </div>
              ))}
            </TimelineTurnFoldRow>
          ) : (
            renderRow(row)
          )}
        </div>
      ))}
      {pendingLabel ? <TimelinePendingRow label={pendingLabel} /> : null}{" "}
      {agentRunning ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <ArrowDownIcon className="size-3 animate-bounce" />
          正在处理…
        </p>
      ) : null}
    </div>
  );
}
