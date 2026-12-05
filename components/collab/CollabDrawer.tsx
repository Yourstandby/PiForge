"use client";

/**
 * 覆盖式抽屉：一个节点的全部事实。
 *
 * 只放真实字段 —— 任务、耗时、工具调用、自动校验、这个 Agent 写过的黑板记录。
 * 没有来源的东西（授权面、交付物勾选）不在这里出现，避免"点得动但没反应"。
 *
 * 停止是唯一的写操作：子 Agent 走 /api/subagents，舰队 Agent 走 /api/fleet，
 * 两个动作都是 Host 已有的 stop，不新增接口。两次点击才算确认。
 */
import { useEffect, useRef, useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import { ILLUS } from "@/lib/collab/model";
import { resolveAvatar, setAvatarOverride } from "@/lib/collab/avatar-store";
import {
  BOARD_KIND_COLOR,
  STATUS_COLOR,
  formatDuration,
  type CollabAgent,
  type CollabGate,
  type CollabCap,
  type CollabStatus,
  type CollabStreamItem,
  type GateConditionId,
} from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";
import { AgentAvatar } from "./AgentAvatar";

const STATUS_KEY: Record<CollabStatus, TranslationKey> = {
  working: "collab.status.working",
  blocked: "collab.status.blocked",
  thinking: "collab.status.thinking",
  idle: "collab.status.idle",
};

const SEAT_KEY: Record<CollabAgent["seat"], TranslationKey> = {
  parent: "collab.seat.parent",
  subagent: "collab.seat.subagent",
  fleet: "collab.seat.fleet",
};

const CONDITION_KEY: Record<GateConditionId, TranslationKey> = {
  verify: "collab.gate.verify",
  deliver: "collab.gate.deliver",
  quiet: "collab.gate.quiet",
  idle: "collab.gate.idle",
};

const KIND_KEY: Record<string, TranslationKey> = {
  note: "collab.kind.note",
  claim: "collab.kind.claim",
  question: "collab.kind.question",
  answer: "collab.kind.answer",
  artifact: "collab.kind.artifact",
};

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-2 py-0.5 text-[11px]">
      <span className="w-[72px] shrink-0 text-[#8A93A3]">{label}</span>
      <span className="min-w-0 break-words text-[#374151]">{value}</span>
    </div>
  );
}

export function CollabDrawer({
  agent,
  agents,
  stream,
  now,
  gate,
  tasks = [],
  caps = [],
  onGrant,
  onClose,
  onOpenSession,
  onLocate,
}: {
  agent: CollabAgent;
  agents: readonly CollabAgent[];
  stream: readonly CollabStreamItem[];
  now: number;
  gate?: CollabGate;
  /** 交付清单（黑板 `task:` 声明 + artifact 收口）。 */
  tasks?: readonly { id: string; label: string; done: boolean }[];
  caps?: readonly CollabCap[];
  /** 授权/撤销：往黑板写一条 grant 记录（追加，不删行）。 */
  onGrant?: (cap: CollabCap, granted: boolean) => void;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
  /** 点血缘里的名字：跳到那个节点。 */
  onLocate?: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    closeRef.current?.focus();
    setConfirmStop(false);
    setStopError(null);
  }, [agent.id]);

  const tools = stream.filter((item) => item.kind === "tool").slice(-8).reverse();
  const lines = stream.filter((item) => item.kind === "board").slice(-6).reverse();

  const stop = async () => {
    if (!confirmStop) {
      setConfirmStop(true);
      return;
    }
    setStopping(true);
    setStopError(null);
    try {
      const response = await fetch(agent.seat === "fleet" ? "/api/fleet" : "/api/subagents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", id: agent.id }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setConfirmStop(false);
    } catch (cause) {
      setStopError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStopping(false);
    }
  };

  return (
    <aside
      role="dialog"
      aria-label={agent.name}
      className="absolute inset-y-0 right-0 z-20 flex w-[360px] max-w-full flex-col border-l border-[#E1E6EE] bg-white shadow-[-16px_0_34px_-22px_rgba(16,24,40,.34)]"
    >
      <header className="flex shrink-0 items-start gap-2 border-b border-[#E8EAEE] px-3 py-2.5">
        <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={40} dim={agent.state === "archived"} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h3 className="min-w-0 truncate text-[12.5px] font-semibold text-[#0F1729]">{agent.name}</h3>
            <span className="shrink-0 rounded-[4px] bg-[#F2F3F6] px-1 font-mono text-[9px] leading-4 text-[#6B7280]">
              {t(SEAT_KEY[agent.seat])}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10px]">
            <span className="inline-flex items-center gap-1" style={{ color: STATUS_COLOR[agent.status] }}>
              <i aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: STATUS_COLOR[agent.status] }} />
              {t(STATUS_KEY[agent.status])}
            </span>
            <span className="text-[#C1C7D2]">·</span>
            <span className="tabular-nums font-mono text-[#8A93A3]">
              {formatDuration((agent.endedAt ?? now) - agent.startedAt)}
            </span>
          </div>
        </div>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          title={t("common.close")}
          aria-label={t("common.close")}
          className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-[13px] leading-5 text-[#8A93A3] hover:bg-[#F2F3F6] hover:text-[#374151]"
        >
          ✕
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {agent.task && (
          <section className="mb-3">
            <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
              {t("collab.detail.task")}
            </h4>
            <p className="text-[12px] leading-[1.68] break-words text-[#3F4757]">{agent.task}</p>
          </section>
        )}

        <section className="mb-3">
          <Row label={t("collab.detail.turnsLabel")} value={t("collab.detail.turns", { count: agent.turns })} />
          <Row label={t("collab.detail.tools")} value={`${agent.toolDone}/${agent.toolTotal}`} />
          {agent.error && <Row label={t("collab.detail.error")} value={agent.error} />}
        </section>

        <section className="mb-3">
          <div className="mb-1 flex items-center gap-1.5">
            <h4 className="font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
              {t("collab.avatar.title")}
            </h4>
            <button
              type="button"
              onClick={() => setAvatarOverride(agent.id, null)}
              className="ml-auto text-[10px] text-[#4F46E5] hover:underline"
            >
              {t("collab.avatar.reset")}
            </button>
          </div>
          <ul className="grid grid-cols-5 gap-1">
            {ILLUS.map((item) => {
              const current = resolveAvatar(agent.id, agent.avatar).illusId === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => setAvatarOverride(agent.id, item.id)}
                    title={item.id}
                    aria-pressed={current}
                    className={`block w-full rounded-[6px] border p-0.5 transition-colors ${
                      current ? "border-[#C7CBF5] bg-[#F7F8FE]" : "border-[#EDF0F5] hover:bg-[#F7F8FA]"
                    }`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- 15 张固定 256px webp */}
                    <img src={`/collab/${item.id}.webp`} alt="" className="h-8 w-full object-contain object-bottom" />
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="mt-1 text-[10px] leading-4 text-[#9AA3B0]">{t("collab.avatar.hint")}</p>
        </section>

        <section className="mb-3">
          <div className="mb-1 flex items-center gap-1.5">
            <h4 className="font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
              {t("collab.verify.title")}
            </h4>
            <span
              className="rounded-[4px] px-1 font-mono text-[9px] leading-4"
              style={
                agent.verified
                  ? { color: "#15803D", background: "#E9F6EE" }
                  : { color: "#B45309", background: "#FDF1E3" }
              }
            >
              {agent.verified ? t("collab.verify.passed") : t("collab.verify.failed")}
            </span>
          </div>
          <p className="text-[11px] leading-5" style={{ color: agent.verified ? "#5A6272" : "#8A4008" }}>
            {agent.verified ? t("collab.verify.passedHint") : t("collab.verify.failedHint")}
          </p>
        </section>

        <section className="mb-3">
          <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
            {t("collab.detail.lineage")}
          </h4>
          {agent.seat === "parent" ? (
            <p className="text-[11px] text-[#5A6272]">{t("collab.detail.root")}</p>
          ) : (
            <button
              type="button"
              onClick={() => onLocate?.(agent.parentId ?? "")}
              className="text-[11px] text-[#4F46E5] hover:underline"
            >
              ↳ {t("collab.seat.main")}
            </button>
          )}
        </section>

        {agent.seat === "parent" && gate && (
          <section className="mb-3">
            <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
              {t("collab.detail.delivery")}
            </h4>
            <ul className="space-y-0.5">
              {gate.conditions.map((condition) => (
                <li key={condition.id} className="flex items-baseline gap-1.5 text-[11px]">
                  <span style={{ color: condition.pass ? "#15803D" : "#B45309" }}>
                    {condition.pass ? "✓" : "·"}
                  </span>
                  <span className={condition.pass ? "text-[#5A6272]" : "text-[#8A4008]"}>
                    {t(CONDITION_KEY[condition.id])}
                  </span>
                  <span className="ml-auto font-mono text-[9px] text-[#9AA3B0]">{condition.value}</span>
                </li>
              ))}
            </ul>
            {tasks.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 border-t border-[#F3F5F8] pt-1.5">
                {tasks.map((task) => (
                  <li key={task.id} className="flex items-baseline gap-1.5 text-[11px]">
                    <span style={{ color: task.done ? "#15803D" : "#9AA3B0" }}>{task.done ? "✓" : "·"}</span>
                    <span className={task.done ? "text-[#5A6272] line-through" : "text-[#374151]"}>{task.label}</span>
                    <span className="ml-auto font-mono text-[9px] text-[#9AA3B0]">{task.id}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-1 text-[10px] leading-4 text-[#9AA3B0]">{t("collab.detail.capsHint")}</p>
          </section>
        )}

        {agent.seat === "parent" && (
          <section className="mb-3">
            <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
              {t("collab.detail.children", { count: agents.length })}
            </h4>
            {agents.length === 0 ? (
              <p className="text-[11px] text-[#9AA3B0]">{t("collab.detail.none")}</p>
            ) : (
              <ul className="space-y-1">
                {agents.map((child) => (
                  <li key={child.id} className="flex items-center gap-1.5 text-[11px]">
                    <AgentAvatar id={child.id} avatar={child.avatar} status={child.status} size={18} dim={child.state === "archived"} />
                    <span className="min-w-0 truncate text-[#374151]">{child.name}</span>
                    <span className="ml-auto shrink-0" style={{ color: STATUS_COLOR[child.status] }}>
                      {t(STATUS_KEY[child.status])}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {tools.length > 0 && (
          <section className="mb-3">
            <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
              {t("collab.recentTools")}
            </h4>
            <ul className="space-y-0.5 font-mono text-[10px] leading-4">
              {tools.map((item) => (
                <li key={item.id} className="flex items-baseline gap-1.5">
                  <span
                    className="shrink-0"
                    style={{ color: item.tone === "fail" ? "#B42318" : item.tone === "ok" ? "#15803D" : "#1D4ED8" }}
                  >
                    {item.tone === "fail" ? "✕" : item.tone === "ok" ? "✓" : "◐"}
                  </span>
                  <span className="shrink-0 text-[#0F1729]">{item.text}</span>
                  {item.detail && <span className="min-w-0 truncate text-[#8A93A3]">{item.detail}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="mb-3">
          <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
            {t("collab.caps.agentTitle")}
          </h4>
          {caps.length === 0 ? (
            <p className="text-[11px] text-[#9AA3B0]">{t("collab.caps.emptyAgent")}</p>
          ) : (
            <ul className="space-y-0.5">
              {caps.map((cap) => (
                <li key={`${cap.kind}:${cap.id}`} className="flex items-center gap-1.5 text-[11px]">
                  <span className="rounded-[4px] bg-[#F2F3F6] px-1 font-mono text-[9px] leading-4 text-[#6B7280]">
                    {cap.kind}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[#374151]">{cap.label}</span>
                  {onGrant && (
                    <button
                      type="button"
                      onClick={() => onGrant(cap, !cap.granted)}
                      className={`h-5 shrink-0 rounded-[6px] border px-1.5 text-[10px] leading-none transition-colors ${
                        cap.granted
                          ? "border-[#E1E6EE] text-[#8A93A3] hover:bg-[#F7F8FA]"
                          : "border-[#CDE7D8] bg-[#F5FBF7] text-[#15803D] hover:bg-[#E9F6EE]"
                      }`}
                    >
                      {cap.granted ? t("collab.caps.revoke") : t("collab.caps.grant")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h4 className="mb-1 font-mono text-[9px] uppercase tracking-[0.06em] text-[#8A93A3]">
            {t("collab.detail.boardLines")}
          </h4>
          {lines.length === 0 ? (
            <p className="text-[11px] text-[#9AA3B0]">{t("collab.detail.none")}</p>
          ) : (
            <ul className="space-y-1">
              {lines.map((item) => (
                <li key={item.id} className="text-[11px] leading-5 text-[#3F4757]">
                  {item.boardKind && (
                    <span
                      className="mr-1 font-mono text-[9px] uppercase"
                      style={{ color: BOARD_KIND_COLOR[item.boardKind] }}
                    >
                      {t(KIND_KEY[item.boardKind] ?? "collab.kind.note")}
                    </span>
                  )}
                  <span className="break-words">{item.text}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <footer className="flex shrink-0 items-center gap-2 border-t border-[#E8EAEE] px-3 py-2">
        {onOpenSession && (
          <button
            type="button"
            onClick={() => onOpenSession(agent.sessionId)}
            className="h-6 rounded-[7px] border border-[#E1E6EE] px-2 text-[11px] text-[#374151] transition-colors hover:bg-[#F7F8FA]"
          >
            {t("collab.openSession")}
          </button>
        )}
        {agent.seat !== "parent" && agent.state === "active" && (
          <button
            type="button"
            onClick={() => void stop()}
            disabled={stopping}
            className={`h-6 rounded-[7px] px-2 text-[11px] transition-colors disabled:opacity-50 ${
              confirmStop
                ? "bg-[#B42318] text-white hover:bg-[#961D14]"
                : "border border-[#F0C9C4] text-[#B42318] hover:bg-[#FDF3F2]"
            }`}
          >
            {stopping ? t("collab.stopping") : confirmStop ? t("collab.stopConfirm") : t("collab.stop")}
          </button>
        )}
        {stopError && (
          <span className="min-w-0 truncate text-[10px] text-[#B42318]">
            {t("collab.stopFailed", { error: stopError })}
          </span>
        )}
      </footer>
    </aside>
  );
}
