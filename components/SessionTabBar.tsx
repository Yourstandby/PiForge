"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "./I18nProvider";
import { ChevronLeft, ChevronRight, PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, X } from "lucide-react";
import { projectNameFromCwd } from "@/lib/project-name";
import { projectTintStyle } from "@/lib/project-color";
import { CollabModeToggle, type CollaborationMode } from "./CollabModeToggle";
import { LoopButton } from "./LoopButton";
import { TabStatusLight } from "./watchdog/StatusDot";
import { dropSideFor, orderTabsByProject, projectKeyOf, type TabDropSide } from "@/lib/tab-order";

/**
 * Browser-style tab strip for the middle chat column.
 *
 * Each open tab owns a mounted ChatSurface (state, stream and draft survive
 * switching), so this component stays presentational: it only reports which tab
 * was selected, closed, or that a new one is wanted.
 */
/** 后台标签的实时状态，用于标题左侧的状态指示灯。 */
export type SessionTabStatus = "none" | "running" | "waiting" | "done";

export interface SessionTabItem {
  key: string;
  title: string;
  /** Null for a not-yet-created session tab ("新会话"). */
  sessionId: string | null;
  /** Project directory of the session; rendered as a breadcrumb before the title. */
  cwd: string | null;
  /** 运行中 / 等待用户处理 / 后台已完成未读 / 普通。 */
  status?: SessionTabStatus;
}

const STATUS_META: Record<
  Exclude<SessionTabStatus, "none">,
  { className: string; labelKey: TranslationKey }
> = {
  running: { className: "bg-accent animate-pulse", labelKey: "tabs.running" },
  waiting: { className: "bg-warning", labelKey: "tabs.waiting" },
  done: { className: "bg-success", labelKey: "tabs.doneUnseen" },
};

interface Props {
  tabs: SessionTabItem[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onNew: () => void;
  /**
   * 拖动排序：把 `fromKey` 放到 `toKey` 的前/后。
   * 省略时不启用拖动（标签栏保持纯点击）。
   */
  onReorder?: (fromKey: string, toKey: string, side: TabDropSide) => void;
  /** 左侧会话栏已收起：在标签栏最左侧显示「展开左侧栏」。 */
  leftCollapsed?: boolean;
  onExpandLeft?: () => void;
  /** 右侧面板已收起：右上角那个按钮变成「展开」。 */
  rightCollapsed?: boolean;
  onExpandRight?: () => void;
  /** 右侧面板正开着：同一个按钮变成「收起」。 */
  onCollapseRight?: () => void;
  /** 当前标签的「单 Agent / 协作」选择；省略时不渲染分段开关。 */
  collaboration?: CollaborationMode;
  onCollaborationChange?: (next: CollaborationMode) => void;
  /** 点「Loop」启动自动 loop；省略时不渲染该按钮。 */
  onStartLoop?: () => void;
  /** loop 正在跑时按钮变成「停止 Loop」，点它中断本会话。 */
  onStopLoop?: () => void;
  /** 有待批任务时点按钮：切到批准入口所在的面板。 */
  onOpenLoopPending?: () => void;
  loopRunning?: boolean;
  loopBusy?: boolean;
  loopError?: string | null;
  /** 上一条迭代的结局，作为按钮 tooltip。 */
  loopOutcome?: string | null;
  /** 挂着人审门、在等人批的任务数。 */
  loopPending?: number;
}

const ICON_BUTTON_CLASS =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]";

export function SessionTabBar({
  tabs,
  activeKey,
  onSelect,
  onClose,
  onNew,
  onReorder,
  leftCollapsed = false,
  onExpandLeft,
  rightCollapsed = false,
  onExpandRight,
  onCollapseRight,
  collaboration,
  onCollaborationChange,
  onStartLoop,
  onStopLoop,
  onOpenLoopPending,
  loopRunning,
  loopBusy,
  loopError,
  loopOutcome,
  loopPending,
}: Props) {
  const { t } = useI18n();
  // onCollapseRight 只在真正的右侧面板开着时才有（协作面板不算），据此判断面板是否展开
  const rightPanelOpen = !rightCollapsed && Boolean(onCollapseRight);
  const [hovered, setHovered] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /**
   * 拖动排序的三个状态：正在拖谁、落点插在谁前/后。
   * 用 ref 同步镜像拖起的那一个 —— dragstart 之后 React 状态可能还没提交，
   * dragover/drop 里必须立刻读到它，否则第一次拖动会判成「没在拖」。
   */
  /**
   * 按项目成组排列：同项目的会话永远挨在一起，组序 = 项目首次出现的顺序。
   * 组首显示色点 + 项目名，组内其余只留色点 + 会话名（项目名重复一次就够了）。
   */
  const ordered = useMemo(
    () => orderTabsByProject(tabs, (tab) => projectKeyOf(tab.cwd)),
    [tabs],
  );
  const reorderable = Boolean(onReorder);
  const dragKeyRef = useRef<string | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; side: TabDropSide } | null>(null);

  const endDrag = useCallback(() => {
    dragKeyRef.current = null;
    setDragKey(null);
    setDropTarget(null);
  }, []);
  // 溢出时在两端显示箭头（替代纯渐变提示），并让滚轮/触控板都能横向滚动
  const [edges, setEdges] = useState({ left: false, right: false });

  const syncEdges = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setEdges((previous) => {
      const next = { left: el.scrollLeft > 2, right: max > 2 && el.scrollLeft < max - 2 };
      return previous.left === next.left && previous.right === next.right ? previous : next;
    });
  }, []);

  const scrollByStep = useCallback((direction: 1 | -1) => {
    const el = listRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(120, el.clientWidth * 0.7), behavior: "smooth" });
  }, []);

  useEffect(() => {
    syncEdges();
    window.addEventListener("resize", syncEdges);
    const el = listRef.current;
    // 普通鼠标滚轮默认只滚纵向：拦下来转成横向滚动（passive:false 才能 preventDefault）
    const onWheel = (event: WheelEvent) => {
      const target = listRef.current;
      if (!target) return;
      if (target.scrollWidth <= target.clientWidth) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return; // 触控板横向手势交给原生
      target.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    el?.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("resize", syncEdges);
      el?.removeEventListener("wheel", onWheel);
    };
  }, [syncEdges, tabs.length]);

  // 切换（含 Ctrl+Tab / 新建标签）后把活动标签滚进视野
  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({ inline: "nearest", block: "nearest" });
    syncEdges();
  }, [activeKey, tabs.length, syncEdges]);


  return (
    <div className="flex h-9 min-w-0 shrink-0 items-stretch gap-0.5 overflow-hidden border-b border-[var(--border)] bg-[var(--bg-panel)] px-1.5 pt-1">
      {/* 左：展开左侧栏（仅在收起时出现），风格与其它图标按钮一致 */}
      {leftCollapsed && onExpandLeft && (
        <button
          type="button"
          onClick={onExpandLeft}
          aria-label={t("shell.showSidebar")}
          title={t("shell.showSidebar")}
          className={`mb-0.5 self-center ${ICON_BUTTON_CLASS}`}
        >
          <PanelLeftOpen size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}

      {/* 溢出时两端出现箭头：点击平滑滚动露出隐藏标签 */}
      {edges.left && (
        <button
          type="button"
          onClick={() => scrollByStep(-1)}
          aria-label={t("tabs.scrollLeft")}
          title={t("tabs.scrollLeft")}
          className="mb-0.5 flex w-5 shrink-0 items-center justify-center self-center rounded text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
        >
          <ChevronLeft size={13} strokeWidth={2.2} aria-hidden="true" />
        </button>
      )}

      {/* 横向滚动（隐藏滚动条 + 滚轮转换）：标签再多也只会滚动，不会撑破容器 */}
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("tabs.list")}
        onScroll={syncEdges}
        /* 标签之间的空隙也要能接住落点，否则对准缝隙时 drop 会被浏览器拒掉 */
        onDragOver={(event) => {
          if (reorderable && dragKeyRef.current) event.preventDefault();
        }}
        className="scrollbar-none relative flex min-w-0 flex-1 flex-nowrap items-stretch gap-0.5 overflow-x-auto overflow-y-hidden overscroll-x-contain scroll-smooth"
      >
        {ordered.map((tab, index) => {
          const active = tab.key === activeKey;
          const project = projectNameFromCwd(tab.cwd);
          const groupKey = projectKeyOf(tab.cwd);
          const isGroupHead = index === 0 || projectKeyOf(ordered[index - 1]!.cwd) !== groupKey;
          const status = tab.status ?? "none";
          const statusMeta = status === "none" ? null : STATUS_META[status];
          return (
            <div
              key={tab.key}
              role="tab"
              aria-selected={active}
              data-active={active ? "true" : undefined}
              tabIndex={0}
              onClick={() => onSelect(tab.key)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(tab.key);
                }
              }}
              onMouseEnter={() => setHovered(tab.key)}
              onMouseLeave={() => setHovered(null)}
              draggable={reorderable}
              data-dragging={dragKey === tab.key ? "true" : undefined}
              onDragStart={(event) => {
                if (!onReorder) return;
                dragKeyRef.current = tab.key;
                setDragKey(tab.key);
                // Firefox 不 setData 就不启动拖拽；Electron 里也靠它给光标配上移动图标。
                event.dataTransfer.setData("text/plain", tab.key);
                event.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={(event) => {
                if (!onReorder || !dragKeyRef.current || dragKeyRef.current === tab.key) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                const rect = event.currentTarget.getBoundingClientRect();
                const side = dropSideFor(event.clientX, rect.left, rect.width);
                setDropTarget((previous) =>
                  previous?.key === tab.key && previous.side === side ? previous : { key: tab.key, side }
                );
              }}
              onDrop={(event) => {
                const from = dragKeyRef.current;
                if (!onReorder || !from || from === tab.key) {
                  endDrag();
                  return;
                }
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                onReorder(from, tab.key, dropSideFor(event.clientX, rect.left, rect.width));
                endDrag();
              }}
              onDragEnd={endDrag}
              onAuxClick={(event) => {
                if (event.button === 1) onClose(tab.key);
              }}
              title={[project, tab.cwd, tab.title, reorderable ? t("tabs.dragHint") : null]
                .filter(Boolean)
                .join(" · ")}
              className={`group relative flex h-8 min-w-[140px] max-w-[240px] shrink-0 cursor-pointer items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-sm pl-2 pr-1 text-[13px] transition-[background-color,color,box-shadow] duration-150 ease-out ${
                isGroupHead && index > 0 ? "ml-1" : ""
              } ${
                active
                  ? "font-semibold text-[var(--text)] shadow-[inset_0_-2px_0_var(--accent)]"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--color-ink-soft)]"
              } ${dragKey === tab.key ? "opacity-40" : ""}`}
            >
              {/* 落点指示线：贴着标签的内侧边，不占位、不吃点击 */}
              {dropTarget?.key === tab.key && dragKey !== tab.key && (
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-0.5 w-[2px] rounded-full bg-[var(--accent)] ${
                    dropTarget.side === "before" ? "left-0" : "right-0"
                  }`}
                />
              )}
              {/* 项目色点：与左侧栏项目色同源（同一套 normalizeProjectPath + 稳定色）。
                  组首才附项目名，组内只留色点 —— 相邻同项目标签在视觉上是一块。 */}
              <span
                aria-hidden="true"
                className="h-[7px] w-[7px] shrink-0 rounded-[2px]"
                style={projectTintStyle(tab.cwd)}
              />
              {isGroupHead && project && (
                <span className="flex shrink-0 items-center gap-1 text-[11px] font-normal text-[var(--text-dim)]">
                  <span className="max-w-[72px] truncate">{project}</span>
                  <span className="opacity-50">/</span>
                </span>
              )}
              {/* 状态指示灯：看门狗红灯优先；否则运行中（蓝）/ 等待操作（琥珀）/ 后台已完成（绿）。
                  看门狗那部分是独立订阅的叶子组件，切标签不会牵动整条标签栏重渲染。 */}
              <TabStatusLight
                sessionId={tab.sessionId}
                fallback={
                  statusMeta ? (
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.className}`}
                      role="img"
                      aria-label={t(statusMeta.labelKey)}
                      title={t(statusMeta.labelKey)}
                    />
                  ) : null
                }
              />
              <span className="min-w-0 flex-1 truncate">{tab.title}</span>
              <button
                type="button"
                aria-label={t("tabs.closeOne", { title: tab.title })}
                title={t("common.close")}
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(tab.key);
                }}
                className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded transition-colors ${
                  hovered === tab.key || active
                    ? "text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
                    : "text-transparent"
                }`}
              >
                <X size={11} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>

      {edges.right && (
        <button
          type="button"
          onClick={() => scrollByStep(1)}
          aria-label={t("tabs.scrollRight")}
          title={t("tabs.scrollRight")}
          className="mb-0.5 flex w-5 shrink-0 items-center justify-center self-center rounded text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
        >
          <ChevronRight size={13} strokeWidth={2.2} aria-hidden="true" />
        </button>
      )}

      {/* 右：协作模式分段开关（右上角）+ 展开右侧面板 + 新建标签 */}
      {collaboration && onCollaborationChange && (
        <div className="mb-0.5 ml-1 self-center">
          <CollabModeToggle value={collaboration} onChange={onCollaborationChange} />
        </div>
      )}

      {/* Loop：紧跟协作开关右边；它是动作不是模式，所以不做成第三段。 */}
      {onStartLoop && onStopLoop && onOpenLoopPending && (
        <LoopButton
          running={loopRunning}
          busy={loopBusy}
          error={loopError}
          outcome={loopOutcome}
          pending={loopPending}
          onStart={onStartLoop}
          onStop={onStopLoop}
          onOpenPending={onOpenLoopPending}
        />
      )}

      {/* 右侧面板开着时隐藏：面板自己的图标栏里已有收起按钮，避免重复 */}
      {(onExpandRight || onCollapseRight) && !rightPanelOpen && (
        <button
          type="button"
          onClick={() => (rightCollapsed ? onExpandRight?.() : onCollapseRight?.())}
          aria-label={rightCollapsed ? t("shell.showRightPanel") : t("panel.collapse")}
          title={rightCollapsed ? t("shell.showRightPanel") : t("panel.collapse")}
          aria-pressed={!rightCollapsed}
          className={`mb-0.5 ml-0.5 self-center ${ICON_BUTTON_CLASS}`}
        >
          {rightCollapsed ? (
            <PanelRightOpen size={15} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <PanelRightClose size={15} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
      )}

      {/* 新建标签：右侧面板开着也保留（用户要求不要藏） */}
      <button
        type="button"
        onClick={onNew}
        title={t("tabs.new")}
        aria-label={t("tabs.new")}
        className={`mb-0.5 ml-0.5 self-center ${ICON_BUTTON_CLASS}`}
      >
        <Plus size={14} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

export default SessionTabBar;
