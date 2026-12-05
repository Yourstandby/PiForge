"use client";

/**
 * 右栏：任务流。
 *
 * 一条纵向泳道，DFS 序渲染，所以交接线在结构上不可能交叉 —— 不靠坐标计算。
 * 连线颜色由子 Agent 的实时状态派生：同一份状态既画卡片也画线，两处不会说两套话。
 *
 * 泳道终点是放行 gate（显式终端节点）：没通过的条件逐条列出来，不留一块
 * 空白让人猜"是不是卡住了"。
 */
import { useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import {
  STATUS_COLOR,
  formatDuration,
  type CollabAgent,
  type CollabGate,
  type CollabStatus,
  type CollabView,
  type GateConditionId,
  type CollabTask,
  type CollabCap,
} from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";
import type { PendingRecruit } from "./RecruitBar";
import { AgentAvatar } from "./AgentAvatar";

const STATUS_KEY: Record<CollabStatus, TranslationKey> = {
  working: "collab.status.working",
  blocked: "collab.status.blocked",
  thinking: "collab.status.thinking",
  idle: "collab.status.idle",
};

const CONDITION_KEY: Record<GateConditionId, TranslationKey> = {
  verify: "collab.gate.verify",
  deliver: "collab.gate.deliver",
  quiet: "collab.gate.quiet",
  idle: "collab.gate.idle",
};

const CONDITION_HINT: Record<GateConditionId, TranslationKey> = {
  verify: "collab.gate.verifyHint",
  deliver: "collab.gate.deliverHint",
  quiet: "collab.gate.quietHint",
  idle: "collab.gate.idleHint",
};

function StatusDot({ status }: { status: CollabStatus }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[10px]" style={{ color: STATUS_COLOR[status] }}>
      <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: STATUS_COLOR[status] }} />
      {t(STATUS_KEY[status])}
    </span>
  );
}

function NodeCard({
  agent,
  now,
  selected,
  onSelect,
  onZoom,
  hovered = false,
  onHover,
  tasks = [],
  caps = [],
}: {
  agent: CollabAgent;
  now: number;
  selected: boolean;
  onSelect: (agentId: string) => void;
  onZoom?: (agentId: string) => void;
  hovered?: boolean;
  onHover?: (agentId: string | null) => void;
  tasks?: readonly CollabTask[];
  caps?: readonly CollabCap[];
}) {
  const { t } = useI18n();
  const archived = agent.state === "archived";
  const duration = formatDuration((agent.endedAt ?? now) - agent.startedAt);
  return (
    <button
      type="button"
      onClick={() => onSelect(agent.id)}
      aria-pressed={selected}
      onMouseEnter={() => onHover?.(agent.id)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(agent.id)}
      onBlur={() => onHover?.(null)}
      className={`group relative flex w-full items-start gap-2 rounded-[11px] border bg-white p-2 text-left transition-shadow ${
        selected
          ? "border-[#C7CBF5] shadow-[0_1px_2px_rgba(16,24,40,.06),0_6px_20px_-12px_rgba(16,24,40,.28)]"
          : hovered
            ? "border-[#D5D9E2] shadow-[0_1px_2px_rgba(16,24,40,.06),0_4px_14px_-10px_rgba(16,24,40,.24)]"
            : "border-[#E8EAEE] shadow-[0_1px_2px_rgba(16,24,40,.06)] hover:border-[#D8DCE4]"
      }`}
    >
      <span
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onZoom?.(agent.id);
        }}
        title={agent.name}
      >
        <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={36} dim={archived} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-[13px] font-semibold text-[#0F1729]">{agent.name}</span>
          {agent.seat === "parent" && (
            <span className="shrink-0 rounded-[4px] bg-[#EEF0FE] px-1 font-mono text-[9px] leading-4 text-[#4F46E5]">
              {t("collab.seat.main")}
            </span>
          )}
          {caps.length > 0 && (
            <span className="shrink-0 rounded-[4px] border border-[#E3E7ED] px-1 font-mono text-[9px] leading-4 text-[#6B7280]">
              {t("collab.caps.badge", {
                skills: caps.filter((cap) => cap.kind === "skill" && cap.granted).length,
                mcp: caps.filter((cap) => cap.kind === "mcp" && cap.granted).length,
              })}
            </span>
          )}
          {agent.placeholder && (
            <span className="shrink-0 rounded-[4px] border border-dashed border-[#DDE3EC] px-1 font-mono text-[9px] leading-4 text-[#8A93A3]">
              {t("collab.seat.default")}
            </span>
          )}
          {agent.seat === "fleet" && (
            <span className="shrink-0 rounded-[4px] border border-[#E3E7ED] px-1 font-mono text-[9px] leading-4 text-[#6B7280]">
              {t("collab.seat.fleet")}
            </span>
          )}
          {agent.unverified && (
            <span
              title={t("collab.verify.failedHint")}
              className="shrink-0 rounded-[4px] border border-[#F3DCB6] bg-[#FDF6EA] px-1 text-[9px] leading-4 text-[#B45309]"
            >
              {t("collab.unverified")}
            </span>
          )}
          <span className="ml-auto shrink-0 tabular-nums font-mono text-[9px] text-[#9AA3B0]">
            {agent.seat === "parent"
              ? t("collab.detail.checklistCount", {
                  done: tasks.filter((task) => task.done).length,
                  total: tasks.length,
                })
              : agent.placeholder || agent.progress === 0
                ? "—"
                : t("collab.progress", { pct: agent.progress })}
          </span>
        </span>
        <span className="mt-0.5 flex items-center gap-1.5">
          <StatusDot status={agent.status} />
          <span className="text-[10px] text-[#C1C7D2]">·</span>
          <span className="min-w-0 truncate text-[10px] text-[#6B7280]">
            {agent.placeholder && agent.role ? agent.role : agent.task || "—"}
          </span>
        </span>
        {agent.seat === "parent" && (
          <>
            <span className="mt-0.5 block truncate font-mono text-[9px] text-[#9AA3B0]">
              fan-out · {agent.children.length} tracks
            </span>
            {tasks.length > 0 && (
              <span className="mt-1 block h-[3px] overflow-hidden rounded-full bg-[#F0F2F6]">
                <span
                  className="block h-full rounded-full bg-[#4F46E5] transition-[width] duration-500"
                  style={{
                    width: `${Math.round((tasks.filter((task) => task.done).length / tasks.length) * 100)}%`,
                  }}
                />
              </span>
            )}
          </>
        )}
        {!archived && !agent.placeholder && (
          <span className="mt-1.5 block h-[3px] overflow-hidden rounded-full bg-[#F0F2F6]">
            <span
              className="block h-full rounded-full transition-[width] duration-500"
              style={{ width: `${agent.progress}%`, background: STATUS_COLOR[agent.status] }}
            />
          </span>
        )}
        <span className="mt-1 flex items-center gap-1.5">
          <span className="shrink-0 text-[10px]" style={{ color: STATUS_COLOR[agent.status] }}>
            {t(STATUS_KEY[agent.status])}
          </span>
          <span className="ml-auto shrink-0 tabular-nums font-mono text-[9px] text-[#9AA3B0]">{duration}</span>
        </span>
      </span>
    </button>
  );
}

function GateCard({
  gate,
  onFix,
  onRelease,
}: {
  gate: CollabGate;
  onFix?: () => void;
  onRelease?: () => void;
}) {
  const { t } = useI18n();
  const open = gate.state === "open";
  const passed = gate.conditions.filter((condition) => condition.pass).length;
  return (
    <section
      className="rounded-[11px] border p-2"
      style={{
        borderColor: open ? "#CDE7D8" : "#EFE2CC",
        background: open ? "#F5FBF7" : "#FDF9F1",
      }}
    >
      <header className="flex items-center gap-1.5">
        <span className="font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">gate</span>
        <span className="text-[11.5px] font-semibold" style={{ color: open ? "#15803D" : "#B45309" }}>
          {open ? t("collab.gate.open") : t("collab.gate.blocked")}
        </span>
        <span className="ml-auto tabular-nums font-mono text-[9px] text-[#9AA3B0]">
          {passed}/{gate.conditions.length}
        </span>
      </header>
      <ul className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5">
        {gate.conditions.map((condition) => (
          <li key={condition.id} className="flex items-baseline gap-1.5 text-[10.5px]">
            <span aria-hidden="true" style={{ color: condition.pass ? "#15803D" : "#B45309" }}>
              {condition.pass ? "✓" : "·"}
            </span>
            <span
              className={condition.pass ? "text-[#5A6272]" : "text-[#8A4008]"}
              title={t(CONDITION_HINT[condition.id])}
            >
              {t(CONDITION_KEY[condition.id])}
            </span>
            <span className="ml-auto tabular-nums font-mono text-[9px] text-[#9AA3B0]">{condition.value}</span>
          </li>
        ))}
      </ul>
      {!open && (
        <p className="mt-1 text-[10px] leading-4 text-[#B45309]">
          {t("collab.gate.blockedBy", {
            items: gate.blockedBy.map((id) => t(CONDITION_KEY[id])).join(" · "),
          })}
        </p>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        {!open && onFix && (
          <button
            type="button"
            onClick={onFix}
            className="h-5 rounded-[6px] border border-[#E7CFA8] bg-white px-1.5 text-[10px] leading-none text-[#8A4008] transition-colors hover:bg-[#FDF1E3]"
          >
            {t("collab.gate.fix")}
          </button>
        )}
        {open && onRelease && (
          <button
            type="button"
            onClick={onRelease}
            className="h-5 rounded-[6px] bg-[#15803D] px-1.5 text-[10px] leading-none text-white transition-colors hover:bg-[#12682F]"
          >
            {t("collab.gate.release")}
          </button>
        )}
        <span className="ml-auto text-[9px] leading-4 text-[#9AA3B0]">{t("collab.gate.hint")}</span>
      </div>
    </section>
  );
}

function ArchivedRow({
  agents,
  now,
  selectedId,
  onSelect,
}: {
  agents: readonly CollabAgent[];
  now: number;
  selectedId: string | null;
  onSelect: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="rounded-[11px] border border-dashed border-[#DDE3EC] bg-[#FBFBFD]">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-[#6B7280] hover:text-[#374151]"
      >
        <span className="min-w-0 truncate">{t("collab.archivedRow", { count: agents.length })}</span>
        <span className="ml-auto shrink-0 font-mono text-[9px] text-[#9AA3B0]">{expanded ? "−" : "+"}</span>
      </button>
      {expanded && (
        <ul className="space-y-0.5 px-2 pb-1.5">
          {agents.map((agent) => (
            <li key={agent.id}>
              <button
                type="button"
                onClick={() => onSelect(agent.id)}
                aria-pressed={selectedId === agent.id}
                className={`flex w-full items-center gap-1.5 rounded-[7px] px-1 py-0.5 text-left text-[11px] hover:bg-white ${
                  selectedId === agent.id ? "bg-white" : ""
                }`}
              >
                <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={18} dim />
                <span className="min-w-0 truncate text-[#4B5563]">{agent.name}</span>
                <StatusDot status={agent.status} />
                <span className="ml-auto shrink-0 tabular-nums font-mono text-[9px] text-[#9AA3B0]">
                  {formatDuration((agent.endedAt ?? now) - agent.startedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function CollabBoard({
  view,
  now,
  selectedId,
  onSelect,
  error,
  onExpand,
  onGateFix,
  onGateRelease,
  onZoom,
  pending = [],
  onApprovePending,
  onRejectPending,
  live,
  onToggleLive,
}: {
  view: CollabView;
  now: number;
  selectedId: string | null;
  onSelect: (agentId: string) => void;
  error?: string | null;
  onExpand?: () => void;
  onGateFix?: () => void;
  onGateRelease?: () => void;
  onZoom?: (agentId: string) => void;
  pending?: readonly PendingRecruit[];
  onApprovePending?: (item: PendingRecruit) => void;
  onRejectPending?: (item: PendingRecruit) => void;
  live?: boolean;
  onToggleLive?: () => void;
}) {
  const { t } = useI18n();
  const parent = view.agents[0]!;
  const children = view.agents.slice(1);
  /** 默认席位只画卡，不参与"运行/归档"这些事实计数。 */
  const real = children.filter((agent) => !agent.placeholder);
  const active = real.filter((agent) => agent.state === "active");
  const archived = real.filter((agent) => agent.state === "archived");
  /** 只看：按实时状态过滤泳道，默认全部。 */
  const [only, setOnly] = useState<"all" | "working" | "blocked">("all");
  /** 悬停联动：悬停一张卡时，其它轨的连线退到后面。 */
  const [hovered, setHovered] = useState<string | null>(null);
  const shown = only === "all" ? children : children.filter((child) => child.status === only);

  return (
    <section className="flex h-full min-w-0 flex-col bg-[#FBFBFD]">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-[#E8EAEE] px-3">
        <h2 className="text-[11px] font-medium text-[#374151]">{t("collab.board")}</h2>
        <span className="font-mono text-[9px] leading-4 text-[#8A93A3]">
          {t("collab.board.nodes", { nodes: view.agents.length, active: active.length })}
        </span>
        {archived.length > 0 && (
          <span className="rounded-full bg-[#F2F3F6] px-1.5 font-mono text-[9px] leading-4 text-[#6B7280]">
            {t("collab.countArchived", { count: archived.length })}
          </span>
        )}
        {view.counts.unverified > 0 && (
          <span className="rounded-full bg-[#FDF1E3] px-1.5 font-mono text-[9px] leading-4 text-[#8A4008]">
            {t("collab.unverifiedCount", { count: view.counts.unverified })}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {(["all", "working", "blocked"] as const).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setOnly(option)}
              aria-pressed={only === option}
              className={`h-5 rounded-[6px] px-1.5 text-[10px] leading-none transition-colors ${
                only === option
                  ? "bg-[#EEF0FE] text-[#4F46E5]"
                  : "text-[#8A93A3] hover:bg-[#F2F3F6] hover:text-[#4B5563]"
              }`}
            >
              {t(
                option === "all"
                  ? "collab.board.filterAll"
                  : option === "working"
                    ? "collab.board.filterWorking"
                    : "collab.board.filterBlocked",
              )}
            </button>
          ))}
        </div>
        <span className="hidden shrink-0 items-center gap-2 pl-1 xl:flex">
          {(["working", "blocked", "thinking", "idle"] as const).map((key) => (
            <span key={key} className="inline-flex items-center gap-1 text-[9px] text-[#6B7280]">
              <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: STATUS_COLOR[key] }} />
              {t(STATUS_KEY[key])}
            </span>
          ))}
        </span>
        <span className="hidden shrink-0 font-mono text-[9px] text-[#9AA3B0] md:inline">
          {t("collab.board.stats", {
            files: view.stats.files,
            open: view.stats.openQuestions,
            fail: view.stats.failedTools,
          })}
        </span>
        {onToggleLive && (
          <button
            type="button"
            onClick={onToggleLive}
            aria-pressed={live}
            className={`ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[10px] leading-none transition-colors ${
              live ? "bg-[#E9F6EE] text-[#15803D]" : "text-[#8A93A3] hover:bg-[#F2F3F6]"
            }`}
          >
            <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
            {live ? t("collab.live.on") : t("collab.live.off")}
          </button>
        )}
        {error && <span className="min-w-0 truncate text-[10px] text-[#B45309]">{error}</span>}
        {onExpand && (
          <button
            type="button"
            onClick={onExpand}
            title={t("collab.expandHint")}
            className="ml-auto h-5 shrink-0 rounded-[6px] border border-[#E1E6EE] px-1.5 text-[10px] leading-none text-[#4B5563] transition-colors hover:bg-[#F2F3F6] hover:text-[#1F2937]"
          >
            {t("collab.expand")}
          </button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        <div className="relative">
          <NodeCard
            agent={parent}
            now={now}
            selected={selectedId === parent.id}
            onSelect={onSelect}
            hovered={hovered === parent.id}
            onHover={setHovered}
            tasks={view.tasks}
            caps={view.caps[parent.id] ?? []}
            {...(onZoom ? { onZoom } : {})}
          />

          {children.length > 0 && (
            <div className="ml-[30px] mt-1 flex items-center gap-1.5" aria-hidden="true">
              <span className="h-3 w-px bg-[#E1E6EE]" />
              <span className="shrink-0 font-mono text-[8px] uppercase tracking-[0.06em] text-[#BFC6D2]">
                fan-out · {children.length} tracks
              </span>
              <span className="h-px min-w-4 flex-1 bg-[#E1E6EE]" />
            </div>
          )}

          {real.length === 0 && children.length === 0 ? (
            <div className="mt-2 rounded-[11px] border border-dashed border-[#DDE3EC] px-2 py-3 text-center">
              <p className="text-[11px] font-medium text-[#5A6272]">{t("collab.emptyBoard")}</p>
              <p className="mt-0.5 text-[10px] leading-4 text-[#9AA3B0]">{t("collab.emptyBoardHint")}</p>
            </div>
          ) : (
            <div className="relative ml-[30px] space-y-2 border-l border-[#E1E6EE] pl-[26px] pt-2">
              {shown.map((child) => (
                <div key={child.id} className="relative">
                  {/* 交接标签：设计稿里挂在连线上的那几个小字（spec / brief / impl / gate）。 */}
                  <span
                    aria-hidden="true"
                    className="absolute -left-[26px] -top-[7px] w-[26px] truncate text-right font-mono text-[8px] uppercase tracking-wide text-[#BFC6D2]"
                  >
                    {child.inbound ?? "recruit"}
                  </span>
                  {/* 交接线：颜色来自这个子 Agent 的实时状态，与卡片同一份数据。 */}
                  <span
                    aria-hidden="true"
                    className="absolute -left-[26px] top-4 h-px w-[26px] transition-opacity"
                    style={{
                      background: STATUS_COLOR[child.status],
                      opacity: hovered && hovered !== child.id ? 0.3 : 1,
                    }}
                  />
                  <NodeCard
                    agent={child}
                    now={now}
                    selected={selectedId === child.id}
                    onSelect={onSelect}
                    hovered={hovered === child.id}
                    onHover={setHovered}
                    tasks={view.tasks}
                    caps={view.caps[child.id] ?? []}
                    {...(onZoom ? { onZoom } : {})}
                  />
                </div>
              ))}
              {pending.map((item) => (
                <div key={item.id} className="relative">
                  <span
                    aria-hidden="true"
                    className="absolute -left-[26px] top-4 h-px w-[26px] bg-[#D8DEE8]"
                  />
                  <div className="rounded-[11px] border border-dashed border-[#DDE3EC] bg-white/80 p-2">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 truncate text-[13px] font-semibold text-[#0F1729]">{item.name}</span>
                      <span className="shrink-0 rounded-[4px] bg-[#FDF1E3] px-1 font-mono text-[9px] leading-4 text-[#8A4008]">
                        {t("collab.recruit.pending")}
                      </span>
                      <span className="ml-auto shrink-0 font-mono text-[9px] text-[#9AA3B0]">—</span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[10px] leading-4 text-[#8A93A3]">{item.task}</p>
                    <div className="mt-1 flex items-center gap-1">
                      {onApprovePending && (
                        <button
                          type="button"
                          onClick={() => onApprovePending(item)}
                          className="h-5 rounded-[6px] bg-[#15803D] px-1.5 text-[10px] leading-none text-white transition-colors hover:bg-[#12682F]"
                        >
                          {t("collab.recruit.approve")}
                        </button>
                      )}
                      {onRejectPending && (
                        <button
                          type="button"
                          onClick={() => onRejectPending(item)}
                          className="h-5 rounded-[6px] border border-[#E1E6EE] px-1.5 text-[10px] leading-none text-[#6B7280] transition-colors hover:bg-[#F7F8FA]"
                        >
                          {t("collab.recruit.reject")}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {children.length > 0 && (
            <div className="mt-2 pl-[56px]">
              <GateCard
                gate={view.gate}
                {...(onGateFix ? { onFix: onGateFix } : {})}
                {...(onGateRelease ? { onRelease: onGateRelease } : {})}
              />
            </div>
          )}

          {archived.length > 0 && (
            <div className="mt-2">
              <ArchivedRow agents={archived} now={now} selectedId={selectedId} onSelect={onSelect} />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
