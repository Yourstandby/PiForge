"use client";

/**
 * 右栏的「协作」标签：任务流常驻，跟着会话走。
 *
 * 这是协作模式的主界面 —— 打开协作开关（标签栏右端）就会切到这里，关掉开关
 * 仍然留着这块板，只是顶部多一条提示，避免"一关就消失、不知道数据去哪了"。
 * 「展开」把它放大成整屏工作台（左流水 + 右任务流），两个形态共用同一份数据。
 */
import { useState } from "react";
import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { useI18n } from "../I18nProvider";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { CollabWorkspace } from "./CollabWorkspace";

export function CollabPane({
  sessionId,
  enabled,
  onEnable,
  onOpenSession,
}: {
  sessionId: string | null;
  enabled: boolean;
  onEnable?: () => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center">
        <p className="text-[11.5px] font-medium text-[#5A6272]">{t("collab.noSession")}</p>
        <p className="text-[10.5px] leading-4 text-[#9AA3B0]">{t("collab.noSessionHint")}</p>
      </div>
    );
  }
  return (
    <CollabPaneLive
      sessionId={sessionId}
      enabled={enabled}
      {...(onEnable ? { onEnable } : {})}
      {...(onOpenSession ? { onOpenSession } : {})}
    />
  );
}

function CollabPaneLive({
  sessionId,
  enabled,
  onEnable,
  onOpenSession,
}: {
  sessionId: string;
  enabled: boolean;
  onEnable?: () => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const { view, now, error } = useCollabWorkspace(sessionId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const selected = selectedId ? view.byId[selectedId] ?? null : null;
  const children = view.agents.slice(1);

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-white">
      {!enabled && (
        <div className="flex shrink-0 items-start gap-2 border-b border-[#F0E4CE] bg-[#FDF8F0] px-2.5 py-1.5 text-[10.5px] leading-4 text-[#8A4008]">
          <span className="min-w-0 flex-1">{t("collab.paneOffHint")}</span>
          {onEnable && (
            <button
              type="button"
              onClick={onEnable}
              className="shrink-0 rounded-[6px] border border-[#E7CFA8] bg-white px-1.5 py-0.5 text-[10px] text-[#8A4008] transition-colors hover:bg-[#FDF1E3]"
            >
              {t("collab.enable")}
            </button>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <CollabBoard
          view={view}
          now={now}
          selectedId={selectedId}
          onSelect={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
          {...(error ? { error } : {})}
          onExpand={() => setExpanded(true)}
        />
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
