"use client";

/**
 * 协作界面（整块）：点标签栏右端的「协作」就切到这里。
 *
 * 两栏 = 设计稿的两栏：
 *   左：任务分配 / 汇报面板（`TaskThread`）—— 人往黑板派任务，agent 在板上认领/汇报；
 *   右：任务流（单泳道 + 放行 gate + 归档行）+ 招募条。
 * 主聊天在这块界面里是收起的：它讲的是「人 ↔ 主 Agent」的对话，和这里的协作流水不是
 * 一回事。切回「单 Agent」立刻回到主聊天。
 */
import { useState } from "react";
import type { BoardKind } from "@contract/domains/board";
import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { useI18n } from "../I18nProvider";
import { CapabilityPanel } from "./CapabilityPanel";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { CollabWorkspace } from "./CollabWorkspace";
import { AgentAvatar } from "./AgentAvatar";
import { RecruitBar, type PendingRecruit } from "./RecruitBar";
import { TaskThread, type FilterId } from "./TaskThread";

export function CollabSurface({
  sessionId,
  cwd,
  onOpenSession,
  onExit,
}: {
  sessionId: string | null;
  cwd: string | null;
  onOpenSession?: (sessionId: string) => void;
  /** 切回「单 Agent」：与标签栏那个开关共用一条状态链路。 */
  onExit?: () => void;
}) {
  const { t } = useI18n();
  if (!sessionId) {
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-1 border-l border-[#E8EAEE] bg-white px-4 text-center">
        <p className="text-[11.5px] font-medium text-[#5A6272]">{t("collab.noSession")}</p>
        <p className="text-[10.5px] leading-4 text-[#9AA3B0]">{t("collab.noSessionHint")}</p>
      </div>
    );
  }
  return (
    <SurfaceLive
      sessionId={sessionId}
      cwd={cwd}
      {...(onOpenSession ? { onOpenSession } : {})}
      {...(onExit ? { onExit } : {})}
    />
  );
}

function SurfaceLive({
  sessionId,
  cwd,
  onOpenSession,
  onExit,
}: {
  sessionId: string;
  cwd: string | null;
  onOpenSession?: (sessionId: string) => void;
  onExit?: () => void;
}) {
  const { t } = useI18n();
  const [live, setLive] = useState(true);
  const { view, now, error, post } = useCollabWorkspace(sessionId, !live);
  const [pending, setPending] = useState<PendingRecruit[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [capsOpen, setCapsOpen] = useState(false);
  const [filter, setFilter] = useState<FilterId>("all");
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const [zoomId, setZoomId] = useState<string | null>(null);

  const selected = selectedId ? view.byId[selectedId] ?? null : null;
  const children = view.agents.slice(1);
  const parent = view.agents[0]!;
  const projectName = cwd ? (cwd.split(/[\\/]/).filter(Boolean).pop() ?? "") : "";
  const stack = view.agents.slice(0, 6);
  const extra = view.agents.length - stack.length;
  const runningNow = view.counts.active > 0;

  const zoomed = zoomId ? view.byId[zoomId] ?? null : null;
  const gateFix = () => {
    const items = view.gate.blockedBy.map((id) => t(`collab.gate.${id}` as never)).join(" · ");
    send(`${t("collab.gate.fixPrefix")} ${items}`, "question");
  };
  const gateRelease = () => send(t("collab.gate.releasePost"), "answer");

  const spawnRecruit = async (target: { name: string; task: string }) => {
    const response = await fetch("/api/subagents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "spawn", sessionId, cwd, name: target.name, task: target.task }),
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
  };

  const send = (text: string, kind: BoardKind) => {
    setPosting(true);
    setPostError(null);
    void post(text, kind)
      .catch((cause: unknown) => {
        setPostError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => setPosting(false));
  };

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col border-l border-[#E8EAEE] bg-white">
      <header className="flex h-[46px] shrink-0 items-center gap-2 border-b border-[#E8EAEE] bg-white px-3">
        <span className="flex shrink-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            className="grid h-5 w-5 place-items-center rounded-[6px] bg-[#4F46E5] text-[10px] font-bold text-white"
          >
            P
          </span>
          <span className="text-[12px] font-semibold text-[#0F1729]">{t("collab.workspace")}</span>
        </span>
        <nav aria-label={t("collab.workspace")} className="flex min-w-0 items-center gap-1 text-[11px]">
          {projectName && (
            <>
              <span className="shrink-0 rounded-[5px] bg-[#F2F3F6] px-1.5 py-0.5 text-[#6B7280]">{projectName}</span>
              <span aria-hidden="true" className="text-[#C1C7D2]">›</span>
            </>
          )}
          <span className="min-w-0 max-w-[180px] truncate text-[#6B7280]">{parent.name}</span>
        </nav>
        <span className="flex shrink-0 items-center gap-1 text-[10px] text-[#6B7280]">
          <i
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ background: runningNow ? "#15803D" : "#9AA3B0" }}
          />
          {runningNow ? t("collab.runState.running") : t("collab.runState.paused")}
        </span>
        <span className="hidden shrink-0 items-center gap-1 rounded-full bg-[#F4F5F7] px-2 py-0.5 text-[10px] text-[#5A6272] xl:inline-flex">
          {t("collab.countActive", { count: view.counts.active })} ·{" "}
          {t("collab.countArchived", { count: view.counts.archived })}
        </span>
        {stack.length > 0 && (
          <span className="ml-auto hidden shrink-0 items-center gap-0.5 lg:flex" aria-label={t("collab.onStage")}>
            {stack.map((agent) => (
              <span key={agent.id} className="-ml-1 first:ml-0 rounded-full ring-2 ring-white">
                <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={20} />
              </span>
            ))}
            {extra > 0 && <span className="ml-1 font-mono text-[9px] text-[#9AA3B0]">+{extra}</span>}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 lg:ml-2">
          <button
            type="button"
            onClick={() => setCapsOpen((value) => !value)}
            aria-pressed={capsOpen}
            className={`h-5 rounded-[6px] border px-1.5 text-[10px] leading-none transition-colors ${
              capsOpen
                ? "border-[#C7CBF5] bg-[#F7F8FE] text-[#4F46E5]"
                : "border-[#E1E6EE] text-[#4B5563] hover:bg-[#F2F3F6]"
            }`}
          >
            {t("collab.caps.button")}
          </button>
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

      {/* 窄屏（<1024px）降级单列：流水在上、任务流在下，抽屉仍覆盖在右侧。 */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-[45%] min-w-0 flex-[55] flex-col border-b border-[#E8EAEE] lg:min-h-0 lg:border-b-0 lg:border-r">
          <TaskThread
            groups={view.groups}
            filter={filter}
            onFilterChange={setFilter}
            onPost={send}
            posting={posting}
            postError={postError}
            error={error}
            title={parent.name}
            summary={t("collab.summary", {
              agents: view.counts.total,
              running: view.counts.working,
              blocked: view.counts.blocked,
            })}
            pending={pending}
            blockedAuthors={view.agents.filter((agent) => agent.status === "blocked").map((agent) => agent.id)}
          />
        </div>
        <div
          className={`flex min-h-0 min-w-0 flex-[45] flex-col transition-[padding] duration-200 ${
            selected ? "lg:pr-[360px]" : ""
          }`}
        >
          <div className="min-h-0 flex-1">
            <CollabBoard
              view={view}
              now={now}
              selectedId={selectedId}
              onSelect={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
              onZoom={setZoomId}
              onGateFix={gateFix}
              onGateRelease={gateRelease}
              pending={pending}
              onApprovePending={(item) => {
                setPending((previous) => previous.filter((row) => row.id !== item.id));
                void spawnRecruit({ name: item.name, task: item.task }).catch(() => undefined);
              }}
              onRejectPending={(item) => setPending((previous) => previous.filter((row) => row.id !== item.id))}
              live={live}
              onToggleLive={() => setLive((value) => !value)}
            />
          </div>
          <RecruitBar
            cwd={cwd}
            agents={view.agents}
            pending={pending}
            onPendingChange={setPending}
            onSpawn={spawnRecruit}
          />
        </div>
      </div>

      <footer className="flex h-7 shrink-0 items-center gap-2 border-t border-[#E8EAEE] bg-white px-3 font-mono text-[9px] text-[#9AA3B0]">
        <span className="truncate">{t("collab.footer.ops")}</span>
        <span className="ml-auto shrink-0">
          {t("collab.footer.tracks", { tracks: view.handoffs.length, handoffs: view.handoffs.length })}
        </span>
      </footer>

      {selected && (
        <CollabDrawer
          agent={selected}
          agents={children}
          stream={view.stream.filter((item) => item.authorId === selected.id)}
          now={now}
          gate={view.gate}
          tasks={view.tasks}
          caps={view.caps[selected.id] ?? []}
          onGrant={(cap, granted) => {
            const ref = `cap:${cap.agentId}:${cap.kind}:${cap.id}`;
            void post(
              `${granted ? "授予" : "撤销"} ${cap.kind} ${cap.id} · ${selected.name}`,
              "grant",
              granted ? [ref] : [ref, "revoke"],
            ).catch(() => undefined);
          }}
          onClose={() => setSelectedId(null)}
          onLocate={(agentId) => setSelectedId(agentId)}
          {...(onOpenSession ? { onOpenSession } : {})}
        />
      )}

      {capsOpen && <CapabilityPanel cwd={cwd} onClose={() => setCapsOpen(false)} />}

      {zoomed && (
        <div
          role="dialog"
          aria-label={`${t("collab.zoom.title")} ${zoomed.name}`}
          className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-[rgba(15,23,41,.28)]"
          onClick={() => setZoomId(null)}
        >
          <div
            className="flex flex-col items-center gap-2 rounded-[16px] border border-[#E1E6EE] bg-white p-4 shadow-[0_24px_60px_-30px_rgba(16,24,40,.5)]"
            onClick={(event) => event.stopPropagation()}
          >
            <AgentAvatar id={zoomed.id} avatar={zoomed.avatar} status={zoomed.status} size={220} />
            <p className="text-[13px] font-semibold text-[#0F1729]">{zoomed.name}</p>
            <p className="font-mono text-[10px] text-[#9AA3B0]">{zoomed.role ?? zoomed.task}</p>
          </div>
          <button
            type="button"
            onClick={() => setZoomId(null)}
            className="rounded-[7px] bg-white/90 px-2 py-1 text-[11px] text-[#374151] hover:bg-white"
          >
            {t("common.close")}
          </button>
        </div>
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
