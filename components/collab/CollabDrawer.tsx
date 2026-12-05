"use client";

/**
 * 覆盖式抽屉（设计稿 .drawer）：一个节点的全部事实。
 *
 * 只放真实字段 —— 状态/进度/耗时、工具调用、自动校验、能力授权、交付清单、
 * 这个 Agent 写过的黑板记录。DOM 与类名对齐设计稿的 dr-* / cap-* / picker。
 *
 * 停止是唯一的写操作：子 Agent 走 /api/subagents，舰队 Agent 走 /api/fleet，
 * 两个动作都是 Host 已有的 stop，不新增接口。两次点击才算确认。
 */
import { useEffect, useRef, useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import { ILLUS } from "@/lib/collab/model";
import { resolveAvatar, setAvatarOverride } from "@/lib/collab/avatar-store";
import {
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
  /** 交付清单（黑板 task: 声明 + artifact 收口）。 */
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
  const isParent = agent.seat === "parent";
  const pct = Math.max(0, Math.min(100, Math.round(agent.progress)));
  const doneTasks = tasks.filter((task) => task.done).length;
  const capOn = caps.filter((cap) => cap.granted).length;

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
      if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
      setConfirmStop(false);
    } catch (cause) {
      setStopError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStopping(false);
    }
  };

  return (
    <aside className="drawer" role="dialog" aria-modal="true" aria-label={agent.name}>
      <header className="dr-head">
        <span className="dr-avatar-wrap">
          <AgentAvatar
            id={agent.id}
            avatar={agent.avatar}
            status={agent.status}
            size={56}
            dim={agent.state === "archived"}
          />
        </span>
        <div className="dr-title-wrap">
          <h3 className="dr-title">{agent.name}</h3>
          <p className="dr-sub">
            {t(SEAT_KEY[agent.seat])} · {t(STATUS_KEY[agent.status])} ·{" "}
            {formatDuration((agent.endedAt ?? now) - agent.startedAt)}
          </p>
        </div>
        <button
          type="button"
          className="dr-close"
          ref={closeRef}
          onClick={onClose}
          title={t("common.close")}
          aria-label={t("common.close")}
        >
          ✕
        </button>
      </header>

      <div className="dr-body">
        <div className="dr-grid">
          <div className="dr-row">
            <span className="dr-k">Status</span>
            <span className="dr-v">
              <i
                aria-hidden="true"
                className="node-dot"
                style={{ position: "static", background: STATUS_COLOR[agent.status], border: 0 }}
              />
              {t(STATUS_KEY[agent.status])}
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">Progress</span>
            <span className="dr-v">
              <span className="meter meter-wide" aria-hidden="true">
                <i className="meter-fill" style={{ width: pct + "%", background: STATUS_COLOR[agent.status] }} />
              </span>
              <span className="dr-pct">{pct}%</span>
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">Turns</span>
            <span className="dr-v mono">{t("collab.detail.turns", { count: agent.turns })}</span>
          </div>
          <div className="dr-row">
            <span className="dr-k">Tools</span>
            <span className="dr-v mono">
              {agent.toolDone}/{agent.toolTotal}
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">挂载</span>
            <span className="dr-v mono">{agent.parentId ?? t("collab.detail.root")}</span>
          </div>
          {agent.task && (
            <div className="dr-row">
              <span className="dr-k">任务</span>
              <span className="dr-v">{agent.task}</span>
            </div>
          )}
          {agent.error && (
            <div className="dr-row">
              <span className="dr-k">{t("collab.detail.error")}</span>
              <span className="dr-v" style={{ color: "#B42318" }}>
                {agent.error}
              </span>
            </div>
          )}
        </div>

        <div className="dr-section">
          <p className="dr-label">{t("collab.avatar.title")}</p>
          <div className="picker">
            <div className="pk-head">
              <span>{t("collab.avatar.title")}</span>
              <span className="pk-note">{t("collab.avatar.hint")}</span>
            </div>
            <div className="pk-grid">
              {ILLUS.map((item) => {
                const current = resolveAvatar(agent.id, agent.avatar).illusId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="pk-item"
                    aria-pressed={current}
                    title={item.id}
                    onClick={() => setAvatarOverride(agent.id, item.id)}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- 15 张固定 256px webp */}
                    <img src={"/collab/" + item.id + ".webp"} alt="" style={{ width: 42, height: 42, objectFit: "contain" }} />
                  </button>
                );
              })}
            </div>
            <div className="pk-row">
              <button type="button" className="pk-reset" onClick={() => setAvatarOverride(agent.id, null)}>
                {t("collab.avatar.reset")}
              </button>
            </div>
          </div>
        </div>

        <div className="dr-section">
          <p className="dr-label">{t("collab.verify.title")}</p>
          <ul className="dr-edges">
            <li className="dr-edge">
              <span className="dr-edge-path">{t("collab.verify.title")}</span>
              <span className="dr-edge-state" data-state={agent.verified ? "active" : "blocked"}>
                {agent.verified ? t("collab.verify.passed") : t("collab.verify.failed")}
              </span>
            </li>
          </ul>
          <p className="dr-lineage">{agent.verified ? t("collab.verify.passedHint") : t("collab.verify.failedHint")}</p>
        </div>

        <div className="dr-section">
          <p className="dr-label">{t("collab.detail.lineage")}</p>
          {isParent ? (
            <p className="dr-lineage">{t("collab.detail.root")}</p>
          ) : (
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => onLocate?.(agent.parentId ?? "")}
            >
              ↳ {t("collab.seat.main")}
            </button>
          )}
        </div>

        {isParent && gate && (
          <div className="dr-section">
            <p className="dr-label">
              {t("collab.detail.delivery")} · {doneTasks}/{tasks.length}
            </p>
            <ul className="dr-tasks">
              {gate.conditions.map((condition) => (
                <li key={condition.id} className="dr-task" data-check={condition.pass ? "done" : "todo"}>
                  <span className="dr-task-box">
                    <span className="dr-task-label">{t(CONDITION_KEY[condition.id])}</span>
                  </span>
                  <span className="dr-task-own">{condition.value}</span>
                </li>
              ))}
              {tasks.map((task) => (
                <li key={task.id} className="dr-task" data-check={task.done ? "done" : "todo"}>
                  <span className="dr-task-box">
                    <span className="dr-task-label">{task.label}</span>
                  </span>
                  <span className="dr-task-own">{task.id}</span>
                </li>
              ))}
            </ul>
            <p className="dr-lineage">{t("collab.detail.capsHint")}</p>
          </div>
        )}

        {isParent && (
          <div className="dr-section">
            <p className="dr-label">{t("collab.detail.children", { count: agents.length })}</p>
            {agents.length === 0 ? (
              <p className="dr-lineage">{t("collab.detail.none")}</p>
            ) : (
              <ul className="dr-edges">
                {agents.map((child) => (
                  <li className="dr-edge" key={child.id}>
                    <AgentAvatar
                      id={child.id}
                      avatar={child.avatar}
                      status={child.status}
                      size={18}
                      dim={child.state === "archived"}
                    />
                    <span className="dr-edge-path">{child.name}</span>
                    <span className="dr-edge-state" data-state={child.status === "blocked" ? "blocked" : "active"}>
                      {t(STATUS_KEY[child.status])}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tools.length > 0 && (
          <div className="dr-section">
            <p className="dr-label">{t("collab.recentTools")}</p>
            <ul className="dr-edges">
              {tools.map((item) => (
                <li className="dr-edge" key={item.id}>
                  <span className="dr-edge-label" style={{ color: STATUS_COLOR[item.tone === "fail" ? "blocked" : item.tone === "ok" ? "working" : "thinking"] }}>
                    {item.tone === "fail" ? "✕" : item.tone === "ok" ? "✓" : "◐"}
                  </span>
                  <span className="dr-edge-path">{item.text}</span>
                  {item.detail && <span className="dr-edge-label">{item.detail}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="dr-section">
          <p className="dr-label">
            {t("collab.caps.agentTitle")} · {capOn}/{caps.length}
          </p>
          {caps.length === 0 ? (
            <p className="dr-lineage">{t("collab.caps.emptyAgent")}</p>
          ) : (
            <div className="cap-groups">
              {(["skill", "mcp"] as const).map((kind) => {
                const rows = caps.filter((cap) => cap.kind === kind);
                return (
                  <div className="cap-group" key={kind}>
                    <p className="cap-group-label">{kind === "skill" ? t("collab.caps.title") : t("collab.caps.scope")}</p>
                    {rows.length === 0 ? (
                      <p className="cap-empty">{t("collab.caps.empty")}</p>
                    ) : (
                      <ul className="cap-list">
                        {rows.map((cap) => (
                          <li
                            className="cap"
                            key={kind + ":" + cap.id}
                            data-state={cap.granted ? "on" : "revoked"}
                            data-kind={kind}
                          >
                            <span className="cap-glyph" aria-hidden="true">
                              {kind === "skill" ? "⚡" : "⛓"}
                            </span>
                            <span className="cap-main">
                              <span className="cap-id">{cap.id}</span>
                              <span className="cap-sub">{cap.label}</span>
                            </span>
                            <span className="cap-calls">{kind}</span>
                            <button
                              type="button"
                              className="cap-btn"
                              aria-pressed={cap.granted}
                              disabled={!onGrant}
                              title={cap.granted ? t("collab.caps.revoke") : t("collab.caps.grant")}
                              onClick={() => onGrant?.(cap, !cap.granted)}
                            >
                              {cap.granted ? t("collab.caps.revoke") : t("collab.caps.grant")}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="dr-section">
          <p className="dr-label">{t("collab.detail.boardLines")}</p>
          {lines.length === 0 ? (
            <p className="dr-lineage">{t("collab.detail.none")}</p>
          ) : (
            <ul className="dr-edges">
              {lines.map((item) => (
                <li className="dr-edge" key={item.id}>
                  {item.boardKind && (
                    <span className="dr-edge-label">{t(KIND_KEY[item.boardKind] ?? "collab.kind.note")}</span>
                  )}
                  <span className="dr-edge-path" style={{ whiteSpace: "normal" }}>
                    {item.text}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <footer className="dr-foot">
        {onOpenSession && (
          <button type="button" className="btn-ghost" onClick={() => onOpenSession(agent.sessionId)}>
            {t("collab.openSession")}
          </button>
        )}
        {agent.seat !== "parent" && agent.state === "active" && (
          <button
            type="button"
            className={confirmStop ? "btn-primary" : "btn-ghost"}
            onClick={() => void stop()}
            disabled={stopping}
          >
            {stopping ? t("collab.stopping") : confirmStop ? t("collab.stopConfirm") : t("collab.stop")}
          </button>
        )}
        {stopError && (
          <span className="pk-err" style={{ margin: 0 }}>
            {t("collab.stopFailed", { error: stopError })}
          </span>
        )}
      </footer>
    </aside>
  );
}
