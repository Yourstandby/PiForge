"use client";

/**
 * 协作工作台：一个会话的整块协作画布（左流水 / 右任务流）。
 *
 * 为什么是覆盖式而不是右栏标签：55/45 双栏 + 纵向泳道需要至少 900px 宽，
 * 塞进 380px 的右栏只会两栏都变形。它从 Agent rail 打开，Esc 关闭，覆盖期
 * 间右侧的真实入口（会话、文件）都还在原处，不动用户的布局。
 *
 * 键盘：↑↓ 在节点间移动，Esc 先关抽屉再关工作台。文本输入框里不接管按键。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { useI18n } from "../I18nProvider";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { TaskThread, type FilterId } from "./TaskThread";
import type { BoardKind } from "@contract/domains/board";

export function CollabWorkspace({
  sessionId,
  sessionTitle,
  onClose,
  onOpenSession,
}: {
  sessionId: string;
  sessionTitle?: string;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const { view, now, error, post, warm } = useCollabWorkspace(sessionId);
  /**
   * 左栏用 TaskThread 而不是只读的 CollabStream：展开之后仍然得能派活、能答复，
   * 否则「展开」只是把可交互的面板换成一块看板 —— 人还得退出去才能说一句话。
   */
  const [filter, setFilter] = useState<FilterId>("all");
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const send = useCallback(
    (text: string, kind: BoardKind) => {
      setPosting(true);
      setPostError(null);
      void post(text, kind)
        .catch((cause: unknown) => setPostError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setPosting(false));
    },
    [post],
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const selected = selectedId ? view.byId[selectedId] ?? null : null;
  const agentIds = useMemo(() => view.agents.map((agent) => agent.id), [view.agents]);

  const select = useCallback((agentId: string) => {
    setSelectedId((current) => (current === agentId ? null : agentId));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (selectedId) setSelectedId(null);
        else onClose();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const index = selectedId ? agentIds.indexOf(selectedId) : -1;
      const next = event.key === "ArrowDown"
        ? Math.min(agentIds.length - 1, index + 1)
        : Math.max(0, index <= 0 ? 0 : index - 1);
      const nextId = agentIds[next];
      if (nextId) setSelectedId(nextId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [agentIds, selectedId, onClose]);

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  const parent = view.agents[0]!;
  const children = view.agents.slice(1);

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="region"
      aria-label={t("collab.workspace")}
      /* 这个窗口 portal 到 body，已经不在 CollabSurface 的 .pf-collab 子树里：
         设计稿 CSS 全是 .pf-collab 后代选择器，根上不补这个类，整块面板就等于没穿衣服。
         外层仍保留 Tailwind 的定位与分栏，两者各管各的。 */
      /* 这个窗口 portal 到 body，已经不在 CollabSurface 的 .pf-collab 子树里：设计稿 CSS
         全是 .pf-collab 后代选择器，根上不补类就等于整块面板没穿衣服。
         再加 app：协作面板的颜色/边框变量（--ink / --border / --accent…）都定义在
         .pf-collab .app 上，少了这一层，卡片会掉进 :root 那套无关的蓝色变量里。
         .app 自己是 grid(46px + 1fr)，与这里的 header + 双栏结构正好对得上。 */
      /* 铺满协作栏这一块盒子（absolute 按父级算），不再 fixed + portal 到 body：
         fixed 之后高度跟视口走、位置跟视口算，面板底下会留一条不归任何容器的空白，
         左侧栏一开还会整体错位。 */
      className="pf-collab app workspace-root absolute inset-0 z-20 border-l border-[#E8EAEE] outline-none"
    >
      <header className="flex h-[46px] shrink-0 items-center gap-2 border-b border-[#E8EAEE] bg-white px-3">
        <span aria-hidden="true" className="brand-mark">
          <svg viewBox="0 0 16 16" width="12" height="12">
            <path d="M8 1.6 14 5v6l-6 3.4L2 11V5z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
            <path d="M8 8v6.4M8 8l6-3M8 8 2 5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" opacity="0.55" />
          </svg>
        </span>
        <h1 className="shrink-0 text-[12.5px] font-semibold text-[#0F1729]">{t("collab.workspace")}</h1>
        <span className="min-w-0 max-w-[36%] truncate text-[11px] text-[#9AA3B0]">
          {sessionTitle || parent.name}
        </span>
        <span className="hidden shrink-0 items-center gap-1 rounded-full bg-[#F4F5F7] px-2 py-0.5 text-[10px] text-[#5A6272] sm:inline-flex">
          {t("collab.countActive", { count: view.counts.active })} ·{" "}
          {t("collab.countArchived", { count: view.counts.archived })}
        </span>
        <span className="ml-auto hidden shrink-0 font-mono text-[9px] text-[#9AA3B0] md:inline">
          {t("collab.keyboard")}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="ml-2 h-6 shrink-0 rounded-[7px] border border-[#E1E6EE] px-2 text-[11px] text-[#374151] transition-colors hover:bg-[#F7F8FA]"
        >
          {t("collab.close")}
        </button>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-[42%] min-w-0 flex-1 flex-col border-b border-[#E8EAEE] lg:border-b-0 lg:border-r">
          <TaskThread
            cwd={null}
            sessionId={sessionId}
            groups={view.groups}
            filter={filter}
            onFilterChange={setFilter}
            onPost={send}
            onWarm={warm}
            posting={posting}
            postError={postError}
            error={error ?? null}
            title={parent.name}
            summary={t("collab.summary", {
              agents: view.counts.total,
              running: view.counts.working,
              blocked: view.counts.blocked,
            })}
            blockedAuthors={children.filter((agent) => agent.status === "blocked").map((agent) => agent.id)}
            onPick={select}
          />
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:max-w-[45%] lg:flex-none">
          <CollabBoard view={view} now={now} selectedId={selectedId} onSelect={select} />
        </div>
        {selected && (
          <CollabDrawer
            agent={selected}
            agents={children}
            stream={view.stream.filter((item) => item.authorId === selected.id)}
            now={now}
            onClose={() => setSelectedId(null)}
            {...(onOpenSession ? { onOpenSession } : {})}
          />
        )}
      </div>
    </div>
  );
}
