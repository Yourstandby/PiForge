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
import { createPortal } from "react-dom";
import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { useI18n } from "../I18nProvider";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { CollabStream } from "./CollabStream";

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
  const { view, now, error } = useCollabWorkspace(sessionId);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const selected = selectedId ? view.byId[selectedId] ?? null : null;
  const agentIds = useMemo(() => view.agents.map((agent) => agent.id), [view.agents]);

  useEffect(() => {
    setHost(document.body);
  }, []);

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

  if (!host) return null;

  const parent = view.agents[0]!;
  const children = view.agents.slice(1);

  return createPortal(
    <div
      ref={rootRef}
      tabIndex={-1}
      role="region"
      aria-label={t("collab.workspace")}
      className="fixed inset-0 z-[60] flex flex-col bg-[#F9FAFB] outline-none"
    >
      <header className="flex h-[46px] shrink-0 items-center gap-2 border-b border-[#E8EAEE] bg-white px-3">
        <span
          aria-hidden="true"
          className="grid h-5 w-5 shrink-0 place-items-center rounded-[6px] bg-[#4F46E5] text-[10px] font-bold text-white"
        >
          P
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
          <CollabStream
            groups={view.groups}
            follow={follow}
            onToggleFollow={() => setFollow((value) => !value)}
            error={error}
            onSelectAgent={select}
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
    </div>,
    host,
  );
}
