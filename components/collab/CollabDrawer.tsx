"use client";

/**
 * 覆盖式抽屉（设计稿 .drawer）：一个节点的全部事实与动作。
 *
 * 数据来源仍是 lib/collab/model.ts + 黑板；模型里没落点的按钮（归队 / 召回 /
 * 释放名额 / 清单勾选 / 能力接入 / 头像与动效）由 CollabSurface 的会话内状态接住，
 * 并在黑板上留一条记录 —— 点得动，也追得回。
 */
import { useEffect, useRef, useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import { ILLUS, capStateOf, type CollabCapDecl } from "@/lib/collab/model";
import { capabilityRisk } from "@/lib/collab/capability-risk";
import {
  resolveAvatar,
  setAvatarDataUrl,
  setAvatarOverride,
  type MotionMode,
} from "@/lib/collab/avatar-store";
import {
  STATUS_COLOR,
  formatDuration,
  type CollabAgent,
  type CollabGate,
  type CollabCap,
  type CollabStatus,
  type CollabStreamItem,
  type CollabTask,
  type GateConditionId,
} from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";
import { useCurrency } from "@/hooks/useCurrency";
import { formatTokenCount } from "@/lib/token-format";
import type { UsageAmount } from "@/lib/collab/usage";
import { MarkdownView } from "../MarkdownView";
import { AgentAvatar } from "./AgentAvatar";
import { EvidenceBadges, type EvidenceLike } from "./EvidenceBadges";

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
  reviewed: "collab.gate.reviewed",
  deliver: "collab.gate.deliver",
  quiet: "collab.gate.quiet",
  idle: "collab.gate.idle",
  audit: "collab.gate.audit",
  stall: "collab.gate.stall",
};

const KIND_KEY: Record<string, TranslationKey> = {
  note: "collab.kind.note",
  claim: "collab.kind.claim",
  question: "collab.kind.question",
  answer: "collab.kind.answer",
  artifact: "collab.kind.artifact",
};

const CAP_STATE_LABEL: Record<string, string> = {
  on: "撤销",
  revoked: "授权",
  gated: "待放行",
  suspended: "已挂起",
  pending: "待批准",
};

const EMPTY_GATE: CollabGate = { state: "open", conditions: [], blockedBy: [] };

/**
 * 一组可接入能力（MCP 或 skill），带一个按名字检索的输入框。
 *
 * 为什么必须分两堆 + 搜索：真机上一屏就有 30 项（5 个 MCP + 25 个 skill），
 * 平铺成一长串 chip 时找一样东西只能从头扫到尾；而且同名 id 分属两边
 * （fast-anything 既是 MCP 也是 skill），混在一起根本分不清点的是哪一个。
 *
 * 折叠只影响"看不见"，不影响排序：命中项永远按原顺序出现，人找过一次下次还在原地。
 */
function CapGroup({
  kind,
  items,
  onAttach,
}: {
  kind: "mcp" | "skill";
  items: readonly CollabCapDecl[];
  onAttach: (decl: CollabCapDecl) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const key = query.trim().toLowerCase();
  const matched = key.length === 0 ? items : items.filter((decl) => decl.id.toLowerCase().includes(key));
  /* 搜过就展开：输了字还收着，等于没搜。 */
  const expanded = open || key.length > 0;
  const shown = expanded ? matched : matched.slice(0, GROUP_PREVIEW);
  if (items.length === 0) return null;
  return (
    <div className="cap-group" data-kind={kind}>
      <div className="cap-group-head">
        <button
          type="button"
          className="cap-group-title"
          aria-expanded={expanded}
          onClick={() => setOpen((value) => !value)}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          {kind === "mcp" ? "MCP" : "技能"}
          <span className="cap-group-n">{items.length}</span>
        </button>
        <input
          type="search"
          className="cap-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={kind === "mcp" ? "按名字搜 MCP" : "按名字搜技能"}
          aria-label={kind === "mcp" ? "按名字搜 MCP" : "按名字搜技能"}
        />
      </div>
      {shown.length === 0 ? (
        <p className="cap-empty">没匹配到「{query.trim()}」</p>
      ) : (
        <div className="cap-chips">
          {shown.map((decl) => (
            <button
              key={decl.id}
              type="button"
              className="cap-chip"
              title={decl.scope + " · " + decl.id}
              onClick={() => onAttach(decl)}
            >
              + {decl.id}
              {/* 同名 MCP 与技能会并排出现两个按钮：种类标签必须可见，否则看着像重复项。
                  （补丁层 .cap-chip-kind 一直在，之前重构分组时把这行漏掉了。） */}
              <span className="cap-chip-kind">{decl.kind === "mcp" ? "MCP" : "技能"}</span>
            </button>
          ))}
        </div>
      )}
      {!expanded && matched.length > shown.length && (
        <button type="button" className="cap-more" onClick={() => setOpen(true)}>
          还有 {matched.length - shown.length} 个
        </button>
      )}
    </div>
  );
}

/** 折叠时每组露出几个：够看出这堆是什么，又不至于把抽屉撑满。 */
const GROUP_PREVIEW = 6;

export function CollabDrawer({
  agent,
  agents,
  stream,
  usage,
  now,
  gate,
  tasks = [],
  evidenceByTask,
  caps = [],
  pool = [],
  recalls = 0,
  released = false,
  motionMode = "idle",
  onMotionMode,
  onToggleTask,
  onArchive,
  onRecall,
  onRelease,
  onResolve,
  onReassign,
  onGrant,
  onAttach,
  onDetach,
  onUploadAvatar,
  onPin,
  onClose,
  onOpenSession,
  onLocate,
}: {
  agent: CollabAgent;
  agents: readonly CollabAgent[];
  stream: readonly CollabStreamItem[];
  /** 本席位累计用量（由 CollabSurface 从整条流水聚合后传下来，与底栏同源）。 */
  usage?: UsageAmount | null;
  now: number;
  gate?: CollabGate;
  /** 交付清单（黑板 task: 声明 + artifact 收口）；done 可被勾选覆盖。 */
  tasks?: readonly CollabTask[];
  /** 交付 id → 交证（label/tone/reviewed）：由 view 折叠后传进来，组件不自己算。 */
  evidenceByTask?: Readonly<Record<string, EvidenceLike>>;
  caps?: readonly CollabCap[];
  /** 池子里还没接入的能力（cap-pool）。 */
  pool?: readonly CollabCapDecl[];
  recalls?: number;
  released?: boolean;
  motionMode?: MotionMode;
  onMotionMode?: (mode: MotionMode) => void;
  onToggleTask?: (task: CollabTask) => void;
  onArchive?: (agent: CollabAgent) => void;
  onRecall?: (agent: CollabAgent) => void;
  onRelease?: (agent: CollabAgent) => void;
  onResolve?: (agent: CollabAgent) => void;
  onReassign?: (agent: CollabAgent) => void;
  /** 授权/撤销：往黑板写一条 grant 记录（追加，不删行）。 */
  onGrant?: (cap: CollabCap, granted: boolean) => void;
  onAttach?: (cap: CollabCap) => void;
  onDetach?: (cap: CollabCap) => void;
  onUploadAvatar?: (dataUrl: string) => void;
  /** 钉住保留开关：写回 Host 的 resident，钉住的终态记录不会被自动回收。 */
  onPin?: (agent: CollabAgent, pinned: boolean) => void;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
  /** 点血缘里的名字：跳到那个节点。 */
  onLocate?: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const { formatCost } = useCurrency();
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  /** 开关先乐观翻转，Host 拒绝时再翻回来 —— 点一下要立刻有反馈。 */
  const [pinned, setPinned] = useState(Boolean(agent.resident));
  const [pinError, setPinError] = useState<string | null>(null);
  /** 放大视图在抽屉内部展开 —— 不再另起弹层，省掉第二层 Esc。 */
  const [zoomOpen, setZoomOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    closeRef.current?.focus();
    setConfirmStop(false);
    setStopError(null);
    setPicker(false);
    setPinned(Boolean(agent.resident));
    setPinError(null);
  }, [agent.id]);

  /* Host 那边的值变了（别的面板钉的、或者被淘汰掉），跟着走。 */
  useEffect(() => {
    setPinned(Boolean(agent.resident));
  }, [agent.resident]);

  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    setPinError(null);
    Promise.resolve(onPin?.(agent, next)).catch((cause: unknown) => {
      setPinned(!next);
      setPinError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  const tools = stream.filter((item) => item.kind === "tool").slice(-8).reverse();
  const lines = stream.filter((item) => item.kind === "board").slice(-6).reverse();
  const isParent = agent.seat === "parent";
  const archived = agent.state === "archived";
  const pct = Math.max(0, Math.min(100, Math.round(agent.progress)));
  const doneTasks = tasks.filter((task) => task.done).length;
  const effectiveGate = gate ?? EMPTY_GATE;
  /**
   * 三态：没验过 ≠ 验了没过。
   *
   * 旧实现只读 agent.verified，于是「本来就没有测试可跑」的席位（只读调研、纯样式
   * 改动）在抽屉里永远红着，而准入检查那一行早就不把它当阻塞 —— 同一份数据两个
   * 结论，且那个红色没有任何人能清掉。现在两边都只读同一个 tone。
   */
  const verifyTone =
    agent.verificationTone ??
    (agent.verified ? "passed" : agent.verificationRequired === true ? "failed" : "unproven");
  const verifyLabel =
    verifyTone === "passed"
      ? t("collab.verify.passed")
      : verifyTone === "failed"
        ? t("collab.verify.failed")
        : t("collab.verify.unproven");
  const verifyHint =
    verifyTone === "passed"
      ? t("collab.verify.passedHint")
      : verifyTone === "failed"
        ? t("collab.verify.failedHint")
        : t("collab.verify.unprovenHint");
  /* 抽屉就是设计稿的"看详细"：把这位 agent 最近一条带 detail 的回答摊开。 */
  const latestDetail = stream.reduce<CollabStreamItem | null>(
    (found, item) => (item.detail ? item : found),
    null,
  );
  const capRows = caps.map((cap) => ({ cap, state: capStateOf(agent, cap, effectiveGate) }));
  const capOn = capRows.filter((row) => row.state === "on").length;
  const canEditCaps = !archived;
  const current = resolveAvatar(agent.id, agent.avatar);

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

  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      setUploadError("只接受图片文件");
      return;
    }
    if (file.size > 1024 * 1024) {
      setUploadError("图片超过 1MB");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setUploadError(null);
      const url = String(reader.result);
      setAvatarDataUrl(agent.id, url);
      onUploadAvatar?.(url);
    };
    reader.onerror = () => setUploadError("读取失败，请重试");
    reader.readAsDataURL(file);
  };

  return (
    <aside className="drawer" role="dialog" aria-modal="true" aria-label={agent.name}>
      <header className="dr-head">
        <span className="dr-avatar-wrap avz" title="双击放大立绘" onDoubleClick={() => setZoomOpen((open) => !open)}>
          <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={56} dim={archived} />
          <button
            type="button"
            className="dr-av-btn"
            onClick={() => setPicker((value) => !value)}
            aria-expanded={picker}
            aria-label={t("collab.avatar.title")}
            title={t("collab.avatar.title")}
          >
            <svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
              <path d="M8.6 1.4 10.6 3.4 4.2 9.8 1.6 10.4 2.2 7.8z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </span>
        <div className="dr-title-wrap">
          <h3 className="dr-title">{agent.name}</h3>
          <p className="dr-sub">
            {t(SEAT_KEY[agent.seat])} · {t(STATUS_KEY[agent.status])}
            {archived ? " · 已归队" : ""}
            {released ? " · 名额已释放" : ""}
          </p>
        </div>
        <button
          type="button"
          className="dr-close dr-zoom"
          onClick={() => setZoomOpen((open) => !open)}
          aria-label="放大立绘"
          aria-expanded={zoomOpen}
          title="放大立绘"
        >
          <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
            <circle cx="5" cy="5" r="3.4" fill="none" stroke="currentColor" strokeWidth="1.15" />
            <path d="M7.7 7.7 10.4 10.4" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
          </svg>
        </button>
        <button type="button" className="dr-close" ref={closeRef} onClick={onClose} aria-label={t("common.close")}>
          ✕
        </button>
      </header>

      {zoomOpen && (
        <section className="dr-zoom-stage" aria-label={"放大立绘 " + agent.name}>
          <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={252} dim={archived} />
          <dl className="dr-zoom-meta">
            <div>
              <dt>模型</dt>
              <dd>{agent.avatar.illusId} · 拟人（非官方）</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>
                <i className="z-dot" aria-hidden="true" style={{ background: STATUS_COLOR[agent.status] }} />
                {archived ? "已归队" : t(STATUS_KEY[agent.status])}
              </dd>
            </div>
            <div>
              <dt>进度</dt>
              <dd>{pct}%</dd>
            </div>
          </dl>
        </section>
      )}

      {picker && (
        <div className="picker" role="group" aria-label={t("collab.avatar.title")}>
          <div className="pk-head">
            <span>{t("collab.avatar.title")}</span>
            <span className="pk-note">{t("collab.avatar.hint")}</span>
          </div>
          <div className="pk-grid">
            {ILLUS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="pk-item"
                aria-pressed={!current.dataUrl && current.illusId === item.id}
                title={item.id}
                aria-label={"使用 " + item.id + " 立绘"}
                onClick={() => setAvatarOverride(agent.id, item.id)}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- 15 张固定 256px webp */}
                <img src={"/collab/" + item.id + ".webp"} alt="" style={{ width: 42, height: 42, objectFit: "contain" }} />
                <span className="pk-name">{item.id}</span>
              </button>
            ))}
          </div>
          <div className="pk-row">
            <label className="pk-upload">
              上传图片
              <input
                type="file"
                accept="image/*"
                onChange={(event) => onFile(event.target.files?.[0])}
              />
            </label>
            <button type="button" className="pk-reset" onClick={() => setAvatarOverride(agent.id, null)}>
              {t("collab.avatar.reset")}
            </button>
            <button type="button" className="pk-reset" onClick={() => setPicker(false)} aria-label="收起头像设置">
              收起
            </button>
          </div>
          <p className="pk-hint">立绘等比完整显示 · 自传图 &lt;1MB · 仅本机内存，刷新即失</p>
          <div className="pk-motion">
            <span>全站动效</span>
            <div className="seg seg-xs" role="group" aria-label="头像动效">
              {(["off", "idle", "scripted"] as const).map((mode) => (
                <button key={mode} type="button" aria-pressed={motionMode === mode} onClick={() => onMotionMode?.(mode)}>
                  {mode}
                </button>
              ))}
            </div>
          </div>
          {uploadError && (
            <p className="pk-err" role="alert">
              {uploadError}
            </p>
          )}
        </div>
      )}

      <div className="dr-body">
        <div className="dr-grid">
          {/* 标签一律用中文人话：Status/Progress/Turns/Tools 是内部字段名，
              读的人只想知道「它在干什么、干了多少」。等宽只留给数字与 id。 */}
          <div className="dr-row">
            <span className="dr-k">状态</span>
            <span className="dr-v">
              <i className="z-dot" aria-hidden="true" style={{ background: STATUS_COLOR[agent.status] }} />
              {archived ? "已归队" : t(STATUS_KEY[agent.status])}
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">进度</span>
            <span className="dr-v">
              <span className="meter meter-wide" aria-hidden="true">
                <i className="meter-fill" style={{ width: pct + "%", background: STATUS_COLOR[agent.status] }} />
              </span>
              <span className="dr-pct">{pct}%</span>
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">轮次</span>
            <span className="dr-v mono">{t("collab.detail.turns", { count: agent.turns })}</span>
          </div>
          {/* 席位小计与底部汇总条同源（lib/collab/usage.ts）：两处各算一遍迟早会打架。
              没有上报就不显示金额 —— 「这个席位没回过用量」和「花了 0 元」是两件事。 */}
          <div className="dr-row">
            <span className="dr-k">用量</span>
            <span className="dr-v mono">
              {usage && usage.reported
                ? formatCost({ usd: usage.costUsd, cny: usage.costCny }, 4) + " · " + formatTokenCount(usage.tokens)
                : t("collab.usage.unreported")}
            </span>
          </div>
          <div className="dr-row">
            <span className="dr-k">工具</span>
            <span className="dr-v mono">
              {agent.toolDone}/{agent.toolTotal}
            </span>
          </div>
          {/* 「挂载」是文件系统用语，这里装的是父节点的名字 —— 人对人只说「谁派来的」。 */}
          <div className="dr-row">
            <span className="dr-k">所属</span>
            <span className="dr-v">
              {agent.parentId ? (agents.find((row) => row.id === agent.parentId)?.name ?? t("collab.detail.root")) : t("collab.detail.root")}
            </span>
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
          {/* 「血缘 / depth 0 / 由主 Agent 招募」全是实现词：人只关心它从哪来、排第几层。
              depth 0 不印 —— 那是所有直属席位的默认值，印出来只是噪声。 */}
          <p className="dr-label">来历</p>
          <p className="dr-lineage">
            {isParent
              ? "这一轮由它自己拆活、分活"
              : (agent.depth > 0 ? "第 " + (agent.depth + 1) + " 层，" : "") + "由 Director 派出"}
          </p>
          {recalls > 0 && <p className="dr-lineage">召回 {recalls} 次，沿用之前的上下文</p>}
        </div>

        <div className="dr-section">
          <p className="dr-label">最近一次动作</p>
          <p className="dr-log">
            {/* startedAt 为 0 的记录（占位席位 / 归档的旧数据）没有起点：
                硬减 now - 0 会印出「+99093h28m」这种不可能成立的读数，跟当初状态条
                那个 4990h 是同一个坑。没有真实起点就干脆不印耗时。 */}
            {agent.startedAt > 0 ? formatDuration((agent.endedAt ?? now) - agent.startedAt) + " · " : ""}
            {agent.error ?? (agent.task || "—")}
          </p>
          {latestDetail?.detail && (
            <div className="dr-detail">
              <MarkdownView text={latestDetail.detail} collapseAt={280} />
            </div>
          )}
        </div>

        <div className="dr-section">
          <p className="dr-label">{t("collab.verify.title")}</p>
          <ul className="dr-edges">
            <li className="dr-edge">
              <span className="dr-edge-path">{t("collab.verify.title")}</span>
              <span className="dr-edge-state" data-state={verifyTone}>
                {verifyLabel}
              </span>
            </li>
          </ul>
          <p className="dr-lineage">{verifyHint}</p>
          {verifyTone !== "passed" && agent.verificationReason && (
            <p className="dr-lineage">{agent.verificationReason}</p>
          )}
        </div>

        <div className="dr-section">
          <p className="dr-label">{t("collab.detail.lineage")}</p>
          {isParent ? (
            <p className="dr-lineage">{t("collab.detail.root")}</p>
          ) : (
            <button type="button" className="btn-ghost btn-xs" onClick={() => onLocate?.(agent.parentId ?? "")}>
              ↳ {t("collab.seat.main")}
            </button>
          )}
        </div>

        {isParent && (
          <div className="dr-section">
            <p className="dr-label">
              {t("collab.detail.delivery")} · {doneTasks}/{tasks.length}
            </p>
            <ul className="dr-tasks">
              {tasks.map((task) => (
                <li key={task.id} className="dr-task" data-check={task.done ? "done" : "todo"}>
                  <label className="dr-task-box">
                    <input
                      type="checkbox"
                      checked={task.done}
                      disabled={!onToggleTask || archived}
                      onChange={() => onToggleTask?.(task)}
                    />
                    <span className="dr-task-label">{task.label}</span>
                  {/* 交付行的交证：同一条交付在左栏显示「验失败」、这里什么都不显示，
                      就是两个地方讲两个故事。evidenceByTask 由调用方从 view 折叠好的记录取。 */}
                  <EvidenceBadges evidence={evidenceByTask?.[task.id]} />
                  </label>
                  <span className="dr-task-own">{task.id}</span>
                </li>
              ))}
              {effectiveGate.conditions.map((condition) => (
                <li key={condition.id} className="dr-task" data-check={condition.pass ? "done" : "todo"}>
                  <span className="dr-task-box">
                    <span className="dr-task-label">{t(CONDITION_KEY[condition.id])}</span>
                  </span>
                  <span className="dr-task-own">{condition.value}</span>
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
                    <AgentAvatar id={child.id} avatar={child.avatar} status={child.status} size={18} dim={child.state === "archived"} />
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
                  <span
                    className="dr-edge-label"
                    style={{
                      color: STATUS_COLOR[item.tone === "fail" ? "blocked" : item.tone === "ok" ? "working" : "thinking"],
                    }}
                  >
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
          <p className="dr-label cap-label">
            {t("collab.caps.agentTitle")} · {capOn}/{capRows.length}
          </p>
          <div className="cap-groups">
            {(["skill", "mcp"] as const).map((kind) => {
              const rows = capRows.filter((row) => row.cap.kind === kind);
              return (
                <div className="cap-group" key={kind}>
                  {/* 分组名说人话：Skills/MCP 是协议名，人要先知道「这是本机能用的工具」还是「外部服务」。 */}
                  <p className="cap-group-label">{kind === "skill" ? "本机技能" : "外部服务"}</p>
                  {rows.length === 0 ? (
                    <p className="cap-empty">{t("collab.caps.empty")}</p>
                  ) : (
                    <ul className="cap-list">
                      {rows.map(({ cap, state }) => {
                        const locked = state === "gated" || state === "suspended" || state === "pending";
                        const on = state === "on";
                        /**
                         * 风险标识：这条能力能不能改变工作区之外的东西。
                         *
                         * 灰点而不是弹窗/红条：授权失败或需要 Gate 时，打断人没有意义
                         * （他们正在看别的东西）；但"为什么点不动"必须能查 —— 原因在
                         * title 里，鼠标一停就能读到。
                         */
                        const risk = capabilityRisk(kind, cap.id);
                        return (
                          <li className="cap" key={kind + ":" + cap.id} data-state={state} data-kind={kind}>
                            <span className="cap-glyph" aria-hidden="true">
                              {kind === "skill" ? "⚡" : "⛓"}
                            </span>
                            <span className="cap-main">
                              <span className="cap-id">{cap.id}</span>
                              <span className="cap-sub">{cap.label}</span>
                            </span>
                            {/* 这里原本重复印一遍 kind（分组标题已经说了）：改成调用次数，
                                没有次数就不占位。 */}
                            {null}
                            {/* 灰点 = 这条能力有对外副作用，需要 Gate 才生效。 */}
                            {risk.gated && (
                              <span
                                className="cap-risk"
                                data-gated="true"
                                title={risk.reason ?? "需要 Gate 放行"}
                                aria-label={risk.reason ?? "需要 Gate 放行"}
                              />
                            )}
                            <button
                              type="button"
                              className="cap-btn"
                              aria-pressed={on}
                              disabled={locked || !canEditCaps || !onGrant}
                              title={
                                state === "gated"
                                  ? risk.reason ?? "准入检查放行后可用"
                                  : on
                                    ? "撤销该授权"
                                    : "授予该能力"
                              }
                              onClick={() => onGrant?.(cap, !on)}
                            >
                              {locked ? CAP_STATE_LABEL[state] : on ? t("collab.caps.revoke") : t("collab.caps.grant")}
                            </button>
                            {on && canEditCaps && onDetach && (
                              <button type="button" className="cap-x" aria-label={"移除 " + cap.id} onClick={() => onDetach(cap)}>
                                ✕
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
          {canEditCaps && onAttach && (
            <div className="cap-pool">
              {/* 标题带上剩余项数：池子有 8 项，只写「还可以接入」看不出还剩几个没试。 */}
              {/*
           * 30 项摊平是扫不完的：按 MCP / 技能分成两组，每组一行搜索框。
           * 分组本身也是信息 —— 同名 id 分属两边（fast-anything 既是 MCP 也是 skill）。
           */}
          <p className="cap-group-label">还可以接入 · {pool.length}</p>
              {/* 空清单要说清两种原因：真装了什么、或者根本没读到。以前只印一句
                  「没有可接入的能力了」，人分不清是该去装，还是面板读错了。 */}
              {pool.length === 0 && (
                <p className="cap-empty">
                  {caps.length === 0
                    ? "这台机器上没有检测到已安装的 MCP / skill：先在 MCP 设置页或 skill 页装好，再回来刷新。"
                    : "已安装的都接上了，没有剩余可接入项。"}
                </p>
              )}
              <div className="cap-pool-groups">
                {(["mcp", "skill"] as const).map((kind) => (
                  <CapGroup
                    key={kind}
                    kind={kind}
                    items={pool.filter((decl) => decl.kind === kind)}
                    onAttach={(decl) =>
                      onAttach({ agentId: agent.id, kind: decl.kind, id: decl.id, label: decl.label, granted: true })
                    }
                  />
                ))}
              </div>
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
                  {item.boardKind && <span className="dr-edge-label">{t(KIND_KEY[item.boardKind] ?? "collab.kind.note")}</span>}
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
        {archived ? (
          <>
            <button type="button" className="btn-primary" onClick={() => onRecall?.(agent)}>
              重新召回
            </button>
            {!released && (
              <button type="button" className="btn-ghost" onClick={() => onRelease?.(agent)}>
                释放名额
              </button>
            )}
            {onOpenSession && (
              <button type="button" className="btn-ghost" onClick={() => onOpenSession(agent.sessionId)}>
                {t("collab.openSession")}
              </button>
            )}
          </>
        ) : agent.status === "blocked" ? (
          <>
            <button type="button" className="btn-primary" onClick={() => onResolve?.(agent)}>
              {t("collab.gate.unblock")}
            </button>
            <button type="button" className="btn-ghost" onClick={() => onReassign?.(agent)}>
              重新分配
            </button>
            {agent.seat !== "parent" && (
              <button type="button" className="btn-ghost" onClick={() => onArchive?.(agent)}>
                归队
              </button>
            )}
          </>
        ) : (
          <>
            {onOpenSession && (
              <button type="button" className="btn-primary" onClick={() => onOpenSession(agent.sessionId)}>
                {t("collab.openSession")}
              </button>
            )}
            {agent.seat !== "parent" && (
              <button type="button" className="btn-ghost" onClick={() => onArchive?.(agent)}>
                归队
              </button>
            )}
          </>
        )}
        {agent.seat !== "parent" && onPin && (
          <button
            type="button"
            className={pinned ? "btn-primary" : "btn-ghost"}
            onClick={togglePin}
            title={
              pinned
                ? "已钉住：这条记录的明细不会被自动回收；再点一下取消"
                : "钉住保留：终态后明细不被自动回收（默认只按时间淘汰）"
            }
          >
            {pinned ? "已钉住" : "钉住"}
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
        {pinError && (
          <span className="pk-err" style={{ margin: 0 }}>
            钉住失败：{pinError}
          </span>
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

