"use client";

/**
 * 协作界面（整块）：点标签栏右端的「协作」就切到这里。
 *
 * 左栏仍是真实聊天（ChatSurface），这一块是它的右半边 —— 顶栏、单泳道任务流、
 * 放行 gate、归档行、抽屉，以及底部那条「让主 Agent 拆任务」的提示。
 *
 * 为什么左栏不复刻原型那套聊天气泡：产品里已经有一份真的聊天（代码块/终端/工具
 * 卡片都在 Transcript 里），再画一套等于两套聊天。原型左栏的语义就是"agent 说话"，
 * 这里直接用真的那份。
 */
import { useState } from "react";
import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { useI18n } from "../I18nProvider";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { CollabWorkspace } from "./CollabWorkspace";

export function CollabSurface({
  sessionId,
  onOpenSession,
  onExit,
  onSuggestPrompt,
}: {
  sessionId: string | null;
  onOpenSession?: (sessionId: string) => void;
  /** 切回「单 Agent」：与标签栏那个开关共用一条状态链路。 */
  onExit?: () => void;
  /** 往左侧输入框预填一段拆分指令 —— 预填，不代替用户发出去。 */
  onSuggestPrompt?: (text: string) => void;
}) {
  const { t } = useI18n();
  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 border-l border-[#E8EAEE] bg-white px-4 text-center">
        <p className="text-[11.5px] font-medium text-[#5A6272]">{t("collab.noSession")}</p>
        <p className="text-[10.5px] leading-4 text-[#9AA3B0]">{t("collab.noSessionHint")}</p>
      </div>
    );
  }
  return (
    <SurfaceLive
      sessionId={sessionId}
      {...(onOpenSession ? { onOpenSession } : {})}
      {...(onExit ? { onExit } : {})}
      {...(onSuggestPrompt ? { onSuggestPrompt } : {})}
    />
  );
}

function SurfaceLive({
  sessionId,
  onOpenSession,
  onExit,
  onSuggestPrompt,
}: {
  sessionId: string;
  onOpenSession?: (sessionId: string) => void;
  onExit?: () => void;
  onSuggestPrompt?: (text: string) => void;
}) {
  const { t } = useI18n();
  const { view, now, error } = useCollabWorkspace(sessionId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const selected = selectedId ? view.byId[selectedId] ?? null : null;
  const children = view.agents.slice(1);
  const parent = view.agents[0]!;
  const live = view.counts.active > 0;

  return (
    <div className="relative flex h-full min-h-0 flex-col border-l border-[#E8EAEE] bg-white">
      <header className="flex h-[42px] shrink-0 items-center gap-2 border-b border-[#E8EAEE] bg-white px-3">
        <span
          aria-hidden="true"
          className="grid h-5 w-5 shrink-0 place-items-center rounded-[6px] bg-[#4F46E5] text-[10px] font-bold text-white"
        >
          P
        </span>
        <span className="shrink-0 text-[12px] font-semibold text-[#0F1729]">{t("collab.workspace")}</span>
        <span className="min-w-0 max-w-[36%] truncate text-[11px] text-[#9AA3B0]">{parent.name}</span>
        <span className="hidden shrink-0 items-center gap-1 rounded-full bg-[#F4F5F7] px-2 py-0.5 text-[10px] text-[#5A6272] xl:inline-flex">
          <i
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ background: live ? "#15803D" : "#9AA3B0" }}
          />
          {t("collab.countActive", { count: view.counts.active })} ·{" "}
          {t("collab.countArchived", { count: view.counts.archived })}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setExpanded(true)}
            title={t("collab.expandHint")}
            className="h-5 rounded-[6px] border border-[#E1E6EE] px-1.5 text-[10px] leading-none text-[#4B5563] transition-colors hover:bg-[#F2F3F6] hover:text-[#1F2937]"
          >
            {t("collab.expand")}
          </button>
          {onExit && (
            <button
              type="button"
              onClick={onExit}
              className="h-5 rounded-[6px] px-1.5 text-[10px] leading-none text-[#8A93A3] transition-colors hover:bg-[#F2F3F6] hover:text-[#374151]"
            >
              {t("collab.switchSingle")}
            </button>
          )}
        </span>
      </header>

      <div className="min-h-0 flex-1">
        <CollabBoard
          view={view}
          now={now}
          selectedId={selectedId}
          onSelect={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
          {...(error ? { error } : {})}
        />
      </div>

      {onSuggestPrompt && (
        <div className="flex shrink-0 items-center gap-2 border-t border-[#E8EAEE] bg-[#FBFBFD] px-3 py-2">
          <span className="min-w-0 flex-1 text-[10px] leading-4 text-[#6B7280]">{t("collab.suggestHint")}</span>
          <button
            type="button"
            onClick={() => onSuggestPrompt(t("collab.suggestPrompt"))}
            className="h-6 shrink-0 rounded-[7px] border border-[#DDE3EC] bg-white px-2 text-[10.5px] text-[#374151] transition-colors hover:border-[#C7CBF5] hover:text-[#4F46E5]"
          >
            {t("collab.suggest")}
          </button>
        </div>
      )}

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

      {expanded && (
        <CollabWorkspace
          sessionId={sessionId}
          onClose={() => setExpanded(false)}
          {...(onOpenSession ? { onOpenSession } : {})}
        />
      )}
    </div>
  );
}
