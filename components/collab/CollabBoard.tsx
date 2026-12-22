"use client";

/**
 * 右栏：任务流板（设计稿 .board 结构）。
 *
 * 一条纵向总线，DFS 序渲染：主管节点 → .bus 里的子节点 → 放行 gate → 归档行。
 * 连线 / tick / 交接标签全部由 CSS 的 .slot/.bus/.stem 生成，组件只负责 DOM 与
 * 数据属性，不再手写坐标。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import { gateTargetsOf, latestToolByAgent, nextByAgentOf, recentToolsByAgent, roleTextOf } from "@/lib/collab/selectors";
import {
  STATUS_COLOR,
  agentKindOf,
  animatedAgentIds,
  capStateOf,
  formatDuration,
  liveCounts,
  seatKindCounts,
  type CollabAgent,
  type CollabCap,
  type CollabGate,
  type CollabStatus,
  type CollabTask,
  type CollabView,
  type GateConditionId,
  flowOf,
} from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";
import type { PendingRecruit } from "./RecruitBar";
import { AgentAvatar } from "./AgentAvatar";
import { CrewStateBadge } from "./CrewStateBadge";
import { crewStateFor } from "@/lib/collab/crew-status";
import type { CrewStateView } from "@/hooks/useCollabHealth";

const STATUS_KEY: Record<CollabStatus, TranslationKey> = {
  working: "collab.status.working",
  blocked: "collab.status.blocked",
  thinking: "collab.status.thinking",
  idle: "collab.status.idle",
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

type NodeCardProps = {
  agent: CollabAgent;
  tasks: readonly CollabTask[];
  caps: readonly CollabCap[];
  selected: boolean;
  onSelect: (agentId: string) => void;
  onHover: (agentId: string | null) => void;
  onZoom?: (agentId: string) => void;
  now: number;
  gate: CollabGate;
  recalls?: number;
  /** 交接去向：设计稿 hop 里的 “→ QA · impl 09:36”。 */
  next?: { name: string; label?: string } | null;
  /** 这位最近一次工具调用：Director 卡靠它「动起来」，而不是只写一句 Working。 */
  pulse?: { text: string; at: number } | null;
  /** 最近几条工具（新的在后）：卡上铺开这一轮在跑什么，成/败各有颜色。 */
  recent?: ReadonlyArray<{ text: string; tone: string }> | null;
  /** 这位正在等更多人手（黑板上的 request:people）。 */
  awaiting?: ReadonlySet<string> | null;
  /** 这一帧轮到他播动效（热态窗口内、且在预算之内）。 */
  animated?: boolean;
  /** 刚被派到活（1.5s 内入场）：播一次「派活到达」的擦入，不是循环动画。 */
  fresh?: boolean;
  /** 这位的申请被配额拒了：角标换成「配额已满」，不再假装还在等。 */
  denied?: { reason: string | null; detail: string } | null;
  /** 同时在下游跑的兄弟数：≥2 才值得说「并行 ×2」，否则读者以为是串行。 */
  parallel?: number;
  /** worker 自己写的状态行归并结果：与面板推断的 status 并排显示，不互相覆盖。 */
  crew?: CrewStateView | null;
  /** 控制面：打断 / 重开（重开 = 新建会话，不是让它自己重启）。 */
  onControl?: (agentId: string, action: "interrupt" | "restart") => void;
  readOnly?: boolean;
  readOnlyReason?: string | undefined;
};

/**
 * 节点卡 memo。
 *
 * 板上每有一个 agent 就有一张卡，而 buildView 每次数据变动都会产出新的 agents
 * 数组；不做 memo 时「任何一处改动 → 全部卡重算 + 重渲染」。这里只有真正影响
 * 这张卡的输入变动才重画，且**刻意忽略 now**：时长与进度已经下沉到叶子组件的
 * 秒表（useElapsed），节点卡本身不该因为时间推进而重画。
 */
const NodeCard = memo(function NodeCard({
  agent,
  tasks,
  caps,
  selected,
  onSelect,
  onHover,
  onZoom,
  now,
  gate,
  recalls = 0,
  next = null,
  parallel = 0,
  pulse = null,
  recent = null,
  awaiting = null,
  animated = false,
  fresh = false,
  denied = null,
  crew = null,
  onControl,
  readOnly = false,
  readOnlyReason,
}: NodeCardProps) {
  const { t } = useI18n();
  /** 头像上单击与双击抢同一个手势：单击延后 180ms，给双击一次反悔的机会。 */
  const zoomTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDir = agent.seat === "parent";
  const archived = agent.state === "archived";
  /* 空位席位不是 Agent：点开只会弹一个永远空的抽屉，所以不给点。 */
  const emptySeat = Boolean(agent.placeholder);
  /**
   * 在等人手 ≠ 卡死。
   *
   * 申请已经写进黑板（request:people），Host 那边可能正在配额判定里等一个名额；
   * 这时候用 blocked 的红点会让人以为它出错了，于是去按停止。这里单独一个标记：
   * 状态点转琥珀，文字仍是等人手。
   */
  const denial = denied ?? null;
  /* 被拒之后就不再"等人手"：脉冲会让人以为还在排队，实际是配额满了。 */
  const waitingForHelp = (awaiting?.has(agent.id) ?? false) && denial === null;
  const pct = Math.max(0, Math.min(100, Math.round(agent.progress)));
  const doneTasks = tasks.filter((task) => task.done).length;
  /**
   * 0% 且没在动的席位不值得各占一条「进度 0%」：四张卡写四遍只是噪声。
   * 一列里唯一需要进度条的是正在推进或卡住的那张。
   */
  const quietProgress = !isDir && pct === 0 && agent.status !== "working" && agent.status !== "blocked";
  /**
   * 「清单 0/0」是不能印的。
   *
   * 之前 isDir 无条件印 checklistCount，于是还没拆出任何一条时，总监卡上写着
   * 「清单 0/0」并配一条空 meter —— 同一块板下面又说「还没有派活」，两句话互相
   * 矛盾，人只能怀疑是不是坏了。没有清单就不说话；拆出条目后照旧显示进度。
   */
  const hasChecklist = isDir && tasks.length > 0;
  const pctText =
    quietProgress || (isDir && !hasChecklist)
      ? ""
      : isDir
        ? t("collab.detail.checklistCount", { done: doneTasks, total: tasks.length })
        : t("collab.progress", { pct });
  /**
   * 预算徽标：已用上下文 / 额度 · 已用轮 / 上限。
   *
   * 只在真派过活（有预算）的人身上出现：占位席位与主 Agent 没有这张单子。
   * 用 token 数而不是百分比 —— 「22k/24k」能解释为什么它下一轮就没了，
   * 「92%」不行。
   */
  const budgetText = agent.budget
    ? (agent.budget.usedTokens === undefined
        ? "–"
        : agent.budget.usedTokens >= 1_000
          ? Math.round(agent.budget.usedTokens / 100) / 10 + "k"
          : String(agent.budget.usedTokens)) +
      "/" +
      (agent.budget.contextTokens >= 1_000
        ? Math.round(agent.budget.contextTokens / 100) / 10 + "k"
        : String(agent.budget.contextTokens)) +
      (agent.budget.maxTurns === null ? "" : " · " + (agent.budget.turns ?? 0) + "/" + agent.budget.maxTurns)
    : "";
  /** 上下文用到 80% 时给徽标上警示色（只用属性，不改「用 token 不用百分比」的约定）。 */
  const budgetWarn = agent.budget !== undefined && agent.budget.contextTokens > 0 &&
    agent.budget.usedTokens !== undefined && agent.budget.usedTokens / agent.budget.contextTokens >= 0.8;
  const capStates = caps.map((cap) => capStateOf(agent, cap, gate));
  const skillsOn = caps.filter((cap, index) => cap.kind === "skill" && capStates[index] === "on").length;
  const mcpOn = caps.filter((cap, index) => cap.kind === "mcp" && capStates[index] === "on").length;
  const capGated = capStates.some((state) => state === "gated");
  const capTally = skillsOn || mcpOn ? "S" + skillsOn + " M" + mcpOn : "";
  const hop = isDir
    ? t("collab.board.fanout", { count: String(agent.children.length) }) +
      (parallel > 1 ? " · " + t("collab.parallel", { n: String(parallel) }) : "")
    : next
      ? "→ " + next.name + " · " + (next.label ?? "handoff")
      : agent.inbound
        ? "→ " + agent.inbound
        : "";
  /*
   * 时长只在「这一位真的干过活」时才印。
   *
   * 判据不是 startedAt > 0：占位席位确实给 0，但真实子 Agent 的 startedAt 是它
   * 入场时刻，一个等了 14 小时才领到活的席位会从入场开始计时，人看到「14h」以为
   * 卡死了 —— 那 14 小时里它什么都没做。有工具调用或已进终态才算干了活。
   */
  const worked = agent.toolTotal > 0 || archived;
  const time =
    worked && agent.startedAt > 0 ? formatDuration((agent.endedAt ?? now) - agent.startedAt) : "";
  /**
   * 角色行。默认席位没有 role 时会退化成任务文本（"等待分配任务"），
   * 而下面那行 node-log 也印任务 —— 同一句话连印两遍，读起来像渲染坏了。
   * 提出来一次，两处都拿它比对。
   */
  const roleText = roleTextOf(agent, t(STATUS_KEY[agent.status]));
  /**
   * 空位席位（还没派活的默认席位）只该有一行身份，不该把「等待分配任务」印两遍。
   *
   * 上一版把占位席位的 task 与 role 一起填成同一句话（team.ts 的 seat.task 没人覆盖），
   * 副标题与 node-log 于是同一行写两遍，四张卡就是八行同样的字 —— 看着像渲染坏了。
   * 占位时整行任务文案都不画：它没有任务可报，状态点已经说了「Idle」。
   */
  const showTask = Boolean(agent.task) && agent.task !== roleText;
  /** 主管的 meter 量的是交付清单比例；子 Agent 量的是工具进度。 */
  const meterPct = isDir ? (tasks.length > 0 ? Math.round((doneTasks / tasks.length) * 100) : 0) : pct;

  return (
    <button
      type="button"
      className="node"
      data-variant={isDir ? "director" : "worker"}
      data-pending="false"
      data-selected={selected ? "true" : "false"}
      /* 状态写进属性，让 CSS 自己认「在干活」—— 从 DOM 反推状态必然落后一帧。 */
      data-status={agent.status}
      /* 收工标记：有结束时刻且已不在跑 = 这一席位的活做完了。
         光束据此「收束」淡出，而不是被直接掐掉（掐掉读作被打断，淡出读作做完了）。 */
      data-settled={agent.endedAt !== null && agent.status === "idle" ? "true" : "false"}
      data-node={agent.id}
      data-empty={emptySeat ? "true" : "false"}
      data-awaiting={waitingForHelp ? "true" : "false"}
      data-animate={animated ? "true" : "false"}
      data-fresh={fresh ? "true" : "false"}
      aria-disabled={emptySeat ? "true" : undefined}
      onClick={() => {
        if (emptySeat) return;
        onSelect(agent.id);
      }}
      onMouseEnter={() => onHover(agent.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(agent.id)}
      onBlur={() => onHover(null)}
      aria-label={agent.name + " · " + (agent.role ?? agent.task) + " · " + t(STATUS_KEY[agent.status]) + " · " + pctText}
    >
      <span
        className="node-av avz"
        title={t("collab.zoom.title")}
        onClick={(event) => {
          event.stopPropagation();
          if (zoomTimer.current) clearTimeout(zoomTimer.current);
          zoomTimer.current = setTimeout(() => {
            zoomTimer.current = null;
            onSelect(agent.id);
          }, 180);
        }}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (zoomTimer.current) {
            clearTimeout(zoomTimer.current);
            zoomTimer.current = null;
          }
          onZoom?.(agent.id);
        }}
      >
        <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={isDir ? 40 : 36} dim={archived} />
        <i className="node-dot" style={{ background: STATUS_COLOR[agent.status] }} aria-hidden="true" />
      </span>
      <span className="node-text">
        <span className="node-line">
          <span className="node-name">{agent.name}</span>
          {/* 状态紧贴名字：原来它孤零零挂在卡右端 56px 的 meta 列里，离头像 300px 远，
              眼睛要在卡的两头来回跳才拼出「这是谁 + 他在干嘛」。颜色仍来自 STATUS_COLOR，
              形状差异由 CSS 按 data-status 给（色盲不只靠色相）。 */}
          <span className="node-status" data-status={agent.status} style={{ color: STATUS_COLOR[agent.status] }}>
            {t(STATUS_KEY[agent.status])}
          </span>
          {/* 状态行是 worker 的**声明**，上面那个 status 是面板的**推断**。两者不一致
              本身就是信息（它说 blocked，面板还在转圈 = 推断过期了），所以并排显示。 */}
          <CrewStateBadge crew={crew} onJump={() => onSelect(agent.id)} />
          {/* 控制面：有 API 没有操作者等于没有。两个动作结果不同（打断留会话、重开换会话），
              所以是两枚按钮而不是一个「重新开始」。重开走会话重建，不由 worker 自己重启 ——
              发一条文本让它「重启自己」Host 会返回 ok:false，会话里只多一句没人执行的话。 */}
          {onControl ? (
            <span className="node-controls inline-flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={readOnly}
                title={readOnly ? readOnlyReason : "打断这一轮（会话保留，可继续说话）"}
                onClick={(event) => {
                  event.stopPropagation();
                  onControl(agent.id, "interrupt");
                }}
                className="rounded-[5px] border border-[#E1E6EE] px-1 text-[10px] leading-4 text-[#4B5563] hover:bg-[#F2F3F6] disabled:opacity-40"
              >
                打断
              </button>
              <button
                type="button"
                disabled={readOnly}
                title={readOnly ? readOnlyReason : "重开 = 新建会话并让它从黑板恢复上下文，不是让它自己重启"}
                onClick={(event) => {
                  event.stopPropagation();
                  onControl(agent.id, "restart");
                }}
                className="rounded-[5px] border border-[#E1E6EE] px-1 text-[10px] leading-4 text-[#4B5563] hover:bg-[#F2F3F6] disabled:opacity-40"
              >
                重开
              </button>
            </span>
          ) : null}
          {agent.placeholder && <span className="node-chip">{t("collab.seat.default")}</span>}
          {/* 常驻 / 临时一眼分得清：常驻跑完还在，临时跑完即终态。 */}
          {agentKindOf(agent) === "resident" && (
            <span className="node-chip" data-tone="resident">
              常驻
            </span>
          )}
          {agentKindOf(agent) === "temp" && (
            <span className="node-chip" data-tone="temp">
              临时
            </span>
          )}
          {recalls > 0 && (
            <span className="node-chip" data-tone="recall">
              已召回 {recalls}
            </span>
          )}
          {agent.seat === "fleet" && <span className="node-chip">{t("collab.seat.fleet")}</span>}
          {waitingForHelp && (
            <span className="node-chip" data-tone="ask">
              等人手
            </span>
          )}
          {denial && (
            <span className="node-chip" data-tone="deny" title={denial.detail}>
              配额已满
            </span>
          )}
        </span>
        <span className="node-sub">
          <span className="node-role">{roleText}</span>
          {capTally && (
            <span
              className="node-caps"
              data-warn={capGated ? "true" : "false"}
              aria-label={t("collab.caps.badge", { skills: skillsOn, mcp: mcpOn })}
            >
              {capTally}
            </span>
          )}
          {budgetText && (
            <span className="node-caps" data-budget="true" data-warn={budgetWarn ? "true" : "false"} title={t("collab.budget.title")}>
              {budgetText}
            </span>
          )}
        </span>
        {(agent.error || (showTask && !agent.placeholder)) && (
          <span className="node-log">{agent.error ?? agent.task}</span>
        )}
        {/* 最近一次工具调用：这是「联动」里最该看见的一层 —— 谁此刻在跑什么。
            Director 没有 task 文本，原来的卡上只有一句 Working，看不出动没动。 */}
        {pulse && (
          <span className="node-log node-pulse">
            刚跑 · {pulse.text} · {formatDuration(Math.max(0, now - pulse.at))} 前
          </span>
        )}
        {/* 这一轮调过哪几个工具：右栏原来只有「最近一条」，看不出链路的形状。 */}
        {recent && recent.length > 1 && (
          <span className="node-tools" aria-label={t("collab.tools.recent", { count: String(recent.length) })}>
            {recent.map((tool, index) => (
              <span key={tool.text + index} className="node-tool" data-tone={tool.tone}>
                {tool.text}
              </span>
            ))}
          </span>
        )}
      </span>
      {/* 进度只在「真的在推进 / 卡住 / 总监位」时才画：idle 的空进度条是纯装饰，
          四张卡各一条，看起来像四个都没干完。 */}
      <span className="node-meta">
        {pctText && (agent.status === "working" || agent.status === "blocked" || isDir) ? (
          <>
            <span className="node-pct" data-wide={isDir ? "true" : "false"}>
              {pctText}
            </span>
            <span className={isDir ? "meter meter-wide" : "meter"} aria-hidden="true">
              {/* 用 transform 而不是 width：width 每秒写一次就是每秒一次 layout，
                  多张卡叠加时掉帧明显；scaleX 只走合成层。transform-origin 在 CSS 里定在左侧。 */}
              <i
                className="meter-fill"
                style={{ transform: "scaleX(" + meterPct / 100 + ")", background: STATUS_COLOR[agent.status] }}
              />
            </span>
          </>
        ) : null}
      </span>
      {/* 第三行是一条「路径 + 时长」行：原来 .hop 独占一格且时距 2px，它和下面的
          清单之间没有分隔，读起来像卡片溢出的残行。现在由 CSS 给它一条细分隔线。 */}
      {(hop || time) && (
        <span className="hop">
          {hop}
          {hop && time ? <span className="hop-sep" aria-hidden="true">·</span> : null}
          {time ? <span className="hop-time">{time}</span> : null}
        </span>
      )}
      {isDir && tasks.length > 0 && (
        <span className="dir-grid">
          {tasks.map((task) => (
            <span
              className="dir-task"
              key={task.id}
              data-check={task.done ? "done" : "todo"}
              data-dropped={task.dropped ? "true" : "false"}
            >
              <i className="dir-glyph" data-state={task.done ? "done" : "todo"} aria-hidden="true" />
              <span className="dir-task-label">{task.label}</span>
            </span>
          ))}
        </span>
      )}
    </button>
  );
}, sameNodeCard);

/**
 * 比较函数：只比真正决定这张卡长相的输入。
 *
 * 为什么不用默认的浅比较：父层每次渲染都会新建 tasks/caps 的切分结果与回调，
 * 浅比较必然判定"变了"，memo 就等于没有。这里按值比较 —— tasks 比 id+done，
 * caps 比 id 列表，回调只比引用（父层已经用 useCallback 固定）。
 */
function sameNodeCard(prev: NodeCardProps, next: NodeCardProps): boolean {
  if (prev.agent !== next.agent) return false;
  if (prev.selected !== next.selected) return false;
  if (prev.gate !== next.gate) return false;
  if (prev.recalls !== next.recalls) return false;
  if (prev.parallel !== next.parallel) return false;
  if (prev.next?.name !== next.next?.name || prev.next?.label !== next.next?.label) return false;
  if (prev.tasks.length !== next.tasks.length) return false;
  for (let index = 0; index < prev.tasks.length; index += 1) {
    if (prev.tasks[index]!.id !== next.tasks[index]!.id) return false;
    if (prev.tasks[index]!.done !== next.tasks[index]!.done) return false;
  }
  if (prev.caps.length !== next.caps.length) return false;
  for (let index = 0; index < prev.caps.length; index += 1) {
    if (prev.caps[index]!.id !== next.caps[index]!.id) return false;
  }
  return true;
}

/**
 * 候选答案的显示文案：一句话说清"选了会发生什么"，不抄一整段模型原文。
 * 原样贴 label 时，一条 80 字的总结会把整行撑满、方框被挤到看不见；
 * 这里只取第一个分句（中英标点都切），超过 18 字再截到 18 并加省略号。
 */
function shortChoiceLabel(label: string): string {
  const raw = label.trim();
  if (!raw) return "…";
  // 第一个分句：句号/分号/叹号/问号/换行都算断句，中英标点一起切。
  const first = raw.split(/[。；;！!？?\n]/)[0]?.trim() ?? "";
  const text = first || raw;
  const chars = Array.from(text);
  return chars.length > 18 ? chars.slice(0, 18).join("") + "…" : text;
}

/**
 * 未决提问下面的候选答案：上下列、每行自带一个自绘方框。
 * 用 li/button 而不是原生 input —— 方框要自己控样式与勾选动画；
 * 点击后锁住（disabled）避免连点把同一个选择派发两次。
 */
function AskChoices({
  choices,
  onPick,
}: {
  choices: readonly { id: string; label: string }[];
  onPick: (choice: { id: string; label: string }) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  return (
    <ul className="node-ask" role="group" aria-label="可选答案">
      {choices.slice(0, 4).map((choice) => {
        const active = picked === choice.id;
        return (
          <li key={choice.id}>
            <button
              type="button"
              className="ask-choice"
              aria-pressed={active}
              data-picked={active ? "true" : "false"}
              disabled={picked !== null}
              onClick={() => {
                if (picked) return;
                setPicked(choice.id);
                onPick(choice);
              }}
            >
              <span className="ask-box" aria-hidden="true">
                <i className="ask-tick" />
              </span>
              <span className="ask-label">{shortChoiceLabel(choice.label)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function PendingNode({
  item,
  onApprove,
  onReject,
}: {
  item: PendingRecruit;
  onApprove?: (item: PendingRecruit) => void;
  onReject?: (item: PendingRecruit) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="node" data-variant="worker" data-pending="true" data-selected="false" role="group">
      <span className="node-av" aria-hidden="true" />
      <span className="node-text">
        <span className="node-line">
          <span className="node-name">{item.name}</span>
          <span className="node-chip">{t("collab.recruit.pending")}</span>
        </span>
        <span className="node-log">{item.task}</span>
      </span>
      <span className="node-meta">
        <span className="node-pct node-pct-none">—</span>
        <span className="node-status" style={{ color: "#8A4008" }}>
          Pending
        </span>
      </span>
      <span className="hop">
        {onApprove && (
          <button type="button" className="gate-go" onClick={() => onApprove(item)}>
            {t("collab.recruit.approve")}
          </button>
        )}
        {onReject && (
          <button type="button" className="gate-go" onClick={() => onReject(item)}>
            {t("collab.recruit.reject")}
          </button>
        )}
      </span>
    </div>
  );
}

function GateCard({
  gate,
  released,
  onFix,
  onRelease,
  targets = {},
  onPick,
  waitNote,
  readOnly = false,
  readOnlyReason,
}: {
  gate: CollabGate;
  /** 已经按下过放行：只有它为真才敢说「已放行 10% 灰度」。 */
  released?: boolean;
  onFix?: () => void;
  onRelease?: () => void;
  /** 条件 id → 卡在哪些 agent 身上（见 lib/collab/selectors.gateTargetsOf）。 */
  targets?: Partial<Record<string, string[]>>;
  onPick?: (agentId: string) => void;
  /** 只剩 idle 时点「解除阻塞」的结果说明：那一条没有可发的指令，只解释为什么不发。 */
  waitNote?: string | null;
  /** 只读（工作区锁在别人手里）：放行是落地动作，先置灰并给出原因。 */
  readOnly?: boolean;
  readOnlyReason?: string | undefined;
}) {
  const { t } = useI18n();
  const tone = gate.state === "open" ? "open" : "blocked";
  /* 两个集合不等价，别混着数：conditions 有 7 条，blockedBy 只收真正挡路的几条
     （reviewed / audit / stall 只报不卡）。上一版条数按 conditions 数、原因按
     blockedBy 取，同一句里两半是两拨人（audit 也不过时印成「X · 2 条未达」）。 */
  const blocking = gate.blockedBy;
  const blockerNames = blocking.map((id) => t(CONDITION_KEY[id])).join(" · ");
  /**
   * 每个未通过条件「还差什么」的一句话。
   *
   * 条件值只有计数（0/4、0），而人能做的动作是有方向的：verify 要那个席位补证据或重跑
   * 失败的那条命令、deliver 要一条带 commit/verify 的汇报、idle 是等它跑完、quiet 是回
   * 那条提问。写在行里，人不必先猜哪个条件是「能自己做」的。
   */
  const conditionHints: Partial<Record<GateConditionId, string>> = {
    verify: t("collab.gate.verifyNext"),
    deliver: t("collab.gate.deliverNext"),
    idle: t("collab.gate.idleNext"),
    quiet: t("collab.gate.quietNext"),
  };
  /**
   * 放行那一句必须由数据决定，不能写死。
   *
   * 上一版无条件印「已放行 10% 灰度 · Ops 接管」：Gate 刚打开、黑板上一份交付物都
   * 没有的时候，卡片照样宣称已放行，下面还挂着 "0 追踪 · 0 handoffs" —— 说的和做的
   * 是两件事。现在只有真的放行过（onRelease 记下来的）才这么说，否则如实报计数。
   *
   * 同理，放行按钮不能写死 disabled：上一版钉死成 disabled，onRelease 永远不触发，
   * gateReleased 于是恒为 false —— 文案说「条件已满足 — 放行即交接」，那颗按钮却
   * 点不动，等于把人请到一个没有门的门口。只有按过之后才该锁住。
   */
  /**
   * 一行都还没派出去的时候，别把「贴一条 commit:/verify: 证据」当成人的下一步。
   *
   * 空板上 deliver 是红的，可它缺的不是证据 —— 是还没开工。这一版之前，条件行印出
   * 「贴一条 commit:/verify: 证据」、结论行再印「阻塞于 黑板上有交付物 · 1 条未达」，
   * 底下那颗按钮发的却是一句催办 note：三句话指向三个动作，而一个都做不到。
   * 现在三处统一说同一件事：先派活。
   */
  const idleBoard = tone === "blocked" && (gate.dispatches ?? 0) === 0 && blocking.length <= 1;
  /**
   * 通过的条件默认收起 —— 七行里六行是绿的，可绿色那几行既不是问题也不是动作，
   * 却把「哪儿卡着」和「解除阻塞」挤到折叠区边缘。默认只留没通过的几行（它们才是
   * 按钮管的那几条），绿色收成一行「其余 N 条已通过 · 展开」。
   *
   * 判据是 pass，不是 blocking：只报不卡的 reviewed / audit / stall 没通过时也算「问题行」，
   * 收起来就等于把它们藏掉（那几行本来就没有别处可看）。点击状态记在组件里，
   * 不写黑板 —— 展开与否是看的人的事，不是团队事实（与 gateWait 同一分寸）。
   */
  const [showPassed, setShowPassed] = useState(false);
  const failedConds = gate.conditions.filter((condition) => !condition.pass);
  const passedConds = gate.conditions.filter((condition) => condition.pass);
  const shownConds = showPassed ? gate.conditions : failedConds;
  const note =
    tone === "blocked" && waitNote
      ? waitNote
      : idleBoard
      ? t("collab.gate.notStarted")
      : tone === "blocked"
      ? t("collab.gate.blockedBy", { items: blockerNames }) + " · " + blocking.length + " 条未达"
      : released
        ? "已放行 10% 灰度 · Ops 接管"
        : t("collab.gate.readyHint");
  return (
    <div className="gate-slot">
      <div className="gate" data-state={tone} role="group" aria-label={"准入检查 · " + t(tone === "open" ? "collab.gate.open" : "collab.gate.blocked")}>
        <div className="gate-head">
          <span className="gate-glyph" aria-hidden="true">
            ⊘
          </span>
          {/* 「Gate · 灰度准入」是内部实现词：人要看的是「这一轮能不能交付」。 */}
          <span className="gate-title">准入检查</span>
          {/* 状态词把结论说完两遍了，第二遍换成「几条」。 */}
          <span
            className="gate-chip"
            data-state={tone}
            title={t(tone === "open" ? "collab.gate.open" : "collab.gate.blocked")}
          >
            {tone === "open" ? t("collab.gate.open") : blocking.length + " 条阻塞"}
          </span>
        </div>
        <div className="gate-conds">
          {passedConds.length > 0 ? (
            <button
              type="button"
              className="gate-fold"
              aria-expanded={showPassed}
              onClick={() => setShowPassed((open) => !open)}
            >
              <i className="gate-cond-dot" aria-hidden="true" />
              <span className="gate-fold-label">
                {t("collab.gate.passedFold", { count: passedConds.length })}
              </span>
              <span className="gate-fold-go" aria-hidden="true">
                {/* 「展开 / 收起」两个词在 336px 右栏里占掉半行，而 aria-expanded 已经
                    把状态说给读屏器了 —— 视觉上收成一个箭头即可。 */}
                {showPassed ? "▾" : "▸"}
              </span>
            </button>
          ) : null}
          {shownConds.map((condition) => {
            /* 没通过、且能指到具体的人 → 这一行可点，点了跳到第一个卡住的人。 */
            const stuck = condition.pass ? [] : (targets[condition.id] ?? []);
            /**
             * 「0/4」这种只有数字的行，人不知道下一步做什么。
             *
             * verify 尤其如此：条件名写的是「全部子 Agent 通过校验」，而它失败时唯一
             * 可行动作是「让那个席位补证据 / 重跑失败的那条命令」—— 谁、哪条命令，
             * 只有点在这一行上跳过去才看得到。把「还差什么」直接印在行里。
             */
            const missing = condition.pass
              ? ""
              : idleBoard && condition.id === "deliver"
                ? t("collab.gate.deliverEmptyNext")
                : (conditionHints[condition.id] ?? "");
            const label = t(CONDITION_KEY[condition.id]);
            /**
             * 分母为 0 的「0/0」既不是 0% 也不是 100%，读起来只像故障。
             * 没有可统计的项时印一个破折号，并说明它为什么是空的；
             * 「0/1」保留原样 —— 那是「1 条里 0 条过」，语义是准的。
             */
            const total = Number(condition.value.split("/")[1]);
            /* 分母为 0 时印破折号，但解释不能塞进 title：title 在触屏和键盘上都不可达，
               而这一格恰恰是判断「这轮 Gate 到底算过没有」的位置。破折号对读屏器只是一声
               "em dash"，所以给它 aria-hidden，另配一句 sr-only 的完整话。 */
            const valueText = total === 0 ? "—" : condition.value;
            return (
              <button
                type="button"
                className="gate-cond"
                key={condition.id}
                data-state={condition.pass ? "ok" : "fail"}
                disabled={stuck.length === 0}
                title={stuck.length > 0 ? "跳到 " + stuck.length + " 个卡住的人" : undefined}
                onClick={() => {
                  if (stuck[0]) onPick?.(stuck[0]);
                }}
              >
                {/* 两行结构：第一行「圆点 + 标签 + 右值」，第二行是灰色的「还差什么」。
                    之前三个 flex 挤在同一行、两个 min-width:0 互相省略，读不成句子。 */}
                <span className="gate-cond-main">
                  <i className="gate-cond-dot" aria-hidden="true" />
                  <span className="gate-cond-label">{label}</span>
                  {!condition.pass && !blocking.includes(condition.id) ? (
                    <span className="gate-cond-tag" title="不算阻塞，计入只报不卡">
                      只报不卡
                    </span>
                  ) : null}
                  <span className="gate-cond-val">
                    <span aria-hidden={total === 0 ? "true" : undefined}>{valueText}</span>
                    {total === 0 ? <span className="sr-only">本轮没有可统计的项</span> : null}
                  </span>
                </span>
                {missing ? <span className="gate-cond-next">{missing}</span> : null}
              </button>
            );
          })}
        </div>
        <div className="gate-foot">
          <span className="gate-note" data-state={idleBoard ? "idle" : tone}>
            {note}
          </span>
          <span className="gate-act">
            {tone === "blocked" ? (
              <button
                type="button"
                className="gate-go gate-go-primary"
                onClick={onFix}
                data-tone={idleBoard ? "start" : undefined}
              >
                {idleBoard ? t("collab.gate.startInstead") : t("collab.gate.unblock")}
              </button>
            ) : (
              <button
                type="button"
                className="gate-go gate-go-primary"
                onClick={onRelease}
                disabled={Boolean(released) || readOnly}
                title={readOnly ? readOnlyReason : undefined}
              >
                {t("collab.gate.release")}
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

function ArchivedRow({
  agents,
  selectedId,
  released = {},
  onSelect,
}: {
  agents: readonly CollabAgent[];
  selectedId: string | null;
  released?: Record<string, boolean>;
  onSelect: (agentId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="archived-rows">
      <p className="archived-cap">回收池 · {agents.length} · 不占总线</p>
      {agents.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className="arow"
          data-node={agent.id}
          aria-pressed={selectedId === agent.id}
          onClick={() => onSelect(agent.id)}
          aria-label={agent.name + " · " + t("collab.archivedRow", { count: agents.length })}
        >
          <span className="arow-dash" aria-hidden="true" />
          <span className="arow-name">{agent.name}</span>
          {/* 回收池里也要分得清常驻与临时：常驻是被召回/归档的固定席位，临时是跑完就收的。 */}
          <span
            className="node-chip"
            data-tone={agentKindOf(agent) === "resident" ? "resident" : "temp"}
          >
            {agentKindOf(agent) === "resident" ? "常驻" : "临时"}
          </span>
          <span className="arow-meta">已归队 · {agent.toolDone} 项</span>
          {released[agent.id] && <span className="arow-tag">名额已释放</span>}
          <span className="arow-go" aria-hidden="true">
            详情
          </span>
        </button>
      ))}
    </div>
  );
}

export function CollabBoard({
  view,
  now,
  selectedId,
  onSelect,
  onGateFix,
  onGateRelease,
  gateReleased,
  onZoom,
  pending = [],
  onApprovePending,
  onRejectPending,
  live,
  onToggleLive,
  gateWaitNote,
  tasks = [],
  caps = {},
  recalls = {},
  released = {},
  decomposing = false,
  recruit,
  drawer,
  ask = null,
  onDecide,
  awaiting = null,
  denied = null,
  crew = {},
  readOnly = false,
  readOnlyReason,
  onControlSeat,
}: {
  view: CollabView;
  now: number;
  selectedId: string | null;
  onSelect: (agentId: string) => void;
  onGateFix?: () => void;
  onGateRelease?: () => void;
  /** 只剩 idle 时按「解除阻塞」的说明（见 CollabSurface 的 gateWait）。 */
  gateWaitNote?: string | null;
  /** 人真的按过放行：Gate 卡片的文案据此决定说"已放行"还是"条件已满足"。 */
  gateReleased?: boolean;
  /** worker id / "*" → 状态行归并结果（来自 /api/collab/health）。 */
  crew?: Record<string, CrewStateView>;
  /** 只读（工作区锁在别人手里）：控制面与合并类按钮一律置灰。 */
  readOnly?: boolean;
  readOnlyReason?: string | undefined;
  onControlSeat?: (agentId: string, action: "interrupt" | "restart") => void;
  onZoom?: (agentId: string) => void;
  pending?: readonly PendingRecruit[];
  onApprovePending?: (item: PendingRecruit) => void;
  onRejectPending?: (item: PendingRecruit) => void;
  live?: boolean;
  onToggleLive?: () => void;
  /** 勾选过后的交付清单（会话内覆盖）。 */
  tasks?: readonly CollabTask[];
  /** 按 agent 分组的能力面（含本机接入的项）。 */
  caps?: Record<string, readonly CollabCap[]>;
  /** 召回次数：卡片右上角那枚「已召回」。 */
  recalls?: Record<string, number>;
  /** 名额已释放的归档节点。 */
  released?: Record<string, boolean>;
  /** 派发之后、第一条回复之前的"拆解中"占位。 */
  decomposing?: boolean;
  /** 招募条：设计稿里它长在 board-body 的最上面。 */
  recruit?: React.ReactNode;
  /** 详情抽屉与它的遮罩：设计稿里它们挂在 .board 内，绝对定位相对板面。 */
  drawer?: React.ReactNode;
  /**
   * 还挂在板上的未决提问：作者是谁 + 可选答案。
   *
   * 左栏有 DecisionPrompt 可点，右栏原来只有个红点 —— 人在看节点时被卡住的是谁
   * 明明一眼可见，却得切回左栏去批准。
   */
  ask?: { agentId: string; choices: ReadonlyArray<{ id: string; label: string }> } | null;
  onDecide?: (choice: { id: string; label: string }) => void;
  /**
   * 正在等更多人手的人（作者 id）。
   *
   * 申请是写在黑板上的一条事实（lib/collab/people-request），能不能真派由 Host 的
   * 配额判定；这里只负责让人一眼看出"他没卡死，是在等人"。
   */
  awaiting?: ReadonlySet<string> | null;
  /** 被配额拒过的申请（作者 id → 原因）：节点角标改说"配额已满"。 */
  denied?: Map<string, { reason: string | null; detail: string }> | null;
}) {
  const { t } = useI18n();
  const parent = view.agents[0]!;
  const all = view.agents.slice(1);
  const real = all.filter((agent) => !agent.placeholder);
  /** 默认席位固定在场（它们带着固定能力待命）；真实同名 Agent 会接替同一张卡。 */
  const rest = all;
  const archived = real.filter((agent) => agent.state === "archived");
  /** 设计稿的 board-sub 阈值：失败工具或未校验就算超阈值。 */
  const over = view.stats.failedTools > 0 || view.counts.unverified > 0;
  /**
   * 板头的 active 要把主 Agent 算进去 —— 他只存在于 view.agents[0]，不进 children
   * 的 counts.active。口径统一走 liveCounts：左上状态行与「在跑/席位」用的是同一份，
   * 两处各写一遍加法就会各自漂移。
   */
  const activeNow = liveCounts(view).active;
  /**
   * 按身份点数：常驻席位（含被常驻 Agent 占用的位子）/ 临时招募 / 外部 worker。
   *
   * 原来只报 view.agents.length —— 4 张从未启动的空位和真实招募混成一个数，
   * 「5 个席位，1 个在跑」读起来像有 5 个东西在忙。所以先剔掉空位再点数：
   * agentKindOf 会把 placeholder 归成 seat（那是给「席位名册」用的），直接在原表上
   * 数还是把空位算成常驻 —— 这就是板头「4 个常驻席」的来源。
   */
  const filled = view.agents.filter((agent) => !agent.placeholder);
  const seatCounts = seatKindCounts(filled);
  /** 一个真席位都没有（空位不算）：板面副行与常驻席数都用它，两句话同源。 */
  const emptyBoard = seatCounts.seat + seatCounts.resident + seatCounts.temp + seatCounts.fleet === 0;
  /** 常驻席 = 有人的席位位子：空位已被 filled 剔掉，这里不再重复判 placeholder。 */
  const residentSeats = seatCounts.seat + seatCounts.resident;
  /** 右栏自己的滚动容器：左栏点了人，要把它滚进视野。 */
  const boardRef = useRef<HTMLDivElement>(null);
  /**
   * 板面副行：只列真正非零的信号。
   *
   * 以前无条件印「0 files · 0 todo · 0 fail」—— 一排零既没信息量，又让人以为
   * 有东西坏了。规则：没值时这一行说人话（没有待处理的事），有值才报数。
   */
  const boardSignals = [
    view.stats.files > 0 ? view.stats.files + " 处改动" : null,
    view.stats.openQuestions > 0 ? view.stats.openQuestions + " 个待回答" : null,
    view.stats.failedTools > 0 ? view.stats.failedTools + " 次失败" : null,
  ].filter((row): row is string => row !== null);
  const [hovered, setHovered] = useState<string | null>(null);
  /**
   * 回调引用必须稳定：NodeCard 是 memo 的，父层每次渲染新建箭头函数会把它
   * 全部判成"变了"，memo 就等于没有。
   */
  const handleHover = useCallback((agentId: string | null) => setHovered(agentId), []);
  const shown = rest.filter((agent) => agent.state === "active");
  const roots = shown.filter((agent) => !agent.parentId || agent.parentId === parent.id || !view.byId[agent.parentId]);
  /**
   * 预设席位的四张空位卡默认收纳。
   *
   * 四张 idle 空位卡常驻在主线上，一进来就把板面撑满，而它们此刻没有任何信息量
   * ——谁被招募谁才该占地方。所以只把「还空着」的（placeholder=true）折进一行，
   * 招募后同一张卡变成真实 Agent（placeholder 已为 false），自然离开这个集合、
   * 回到主线正常显示；跑完归档则走 ArchivedRow，不再回到空位集合。
   * 只剩一张时不折叠：一张卡和折叠行占的高度差不多，折起来反而多一次点击。
   */
  const emptySeats = roots.filter((agent) => agent.placeholder);
  /** 折叠判据只有一个：空位卡多于一张才折。 */
  const idleSeats = emptySeats.length > 1 ? emptySeats : [];
  const visibleRoots = idleSeats.length > 0 ? roots.filter((agent) => !agent.placeholder) : roots;
  const [showSeats, setShowSeats] = useState(false);
  const kidsOf = (id: string) => shown.filter((agent) => agent.parentId === id);

  /* 键盘：板面级快捷键与焦点移动。设计稿里 ↑↓ 走节点、N 招募、A/R 批准拒绝。 */
  const hitRefs = useRef<Record<string, HTMLDivElement | null>>({});
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;

      const pend = pending[0];
      if (event.key === "n" || event.key === "N") {
        const go = document.querySelector<HTMLButtonElement>(".pf-collab .recruit-bar .rb-go");
        if (!go || go.disabled) return;
        event.preventDefault();
        go.click();
        return;
      }
      if ((event.key === "a" || event.key === "A") && pend) {
        event.preventDefault();
        onApprovePending?.(pend);
        return;
      }
      if ((event.key === "r" || event.key === "R") && pend) {
        event.preventDefault();
        onRejectPending?.(pend);
        return;
      }
      if (["ArrowDown", "ArrowUp", "Home", "End"].indexOf(event.key) < 0) return;
      const nodes = shown.filter((agent) => agent.state === "active");
      if (nodes.length === 0) return;
      const current = target && target.getAttribute ? target.getAttribute("data-node") : null;
      let index = nodes.findIndex((agent) => agent.id === current);
      if (event.key === "ArrowDown") index = index < 0 ? 0 : Math.min(nodes.length - 1, index + 1);
      else if (event.key === "ArrowUp") index = index < 0 ? nodes.length - 1 : Math.max(0, index - 1);
      else if (event.key === "Home") index = 0;
      else index = nodes.length - 1;
      event.preventDefault();
      hitRefs.current[nodes[index]!.id]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /**
   * 交接去向查表：一次算完，别在每个节点里各 find 一遍。
   *
   * 原来 nextOf 是每张卡各扫一遍 view.handoffs —— N 个节点就是 N×M，而且它返回
   * 新对象，让 memo 的浅比较每次都不相等。这里按 handoffs 折叠成一张表，
   * 同样的输入得到同样的引用，memo 才真的生效。
   */
  const nextByAgent = useMemo(
    () => nextByAgentOf(view.handoffs, view.byId),
    [view.handoffs, view.byId],
  );
  /** 每个人最近几条工具：卡片上铺开，右栏才看得出「这一轮在跑什么」。 */
  const toolsByAgent = useMemo(() => recentToolsByAgent(view.stream), [view.stream]);
  /**
   * 自动聚焦：有人刚开工就把它滚进视野。
   *
   * 一屏装不下时，正在跑的那张卡停在屏幕外等于没有联动；只在「新出现一个在跑的」
   * 那一刻滚一次，不跟人的手动滚动打架。
   */
  const workingIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const host = boardRef.current;
    const fresh = view.agents.filter(
      (agent) => agent.status === "working" && agent.state === "active" && !workingIds.current.has(agent.id),
    );
    if (host && fresh[0]) {
      const node = host.querySelector<HTMLElement>('[data-node="' + fresh[0].id.replace(/"/g, '\\"') + '"]');
      node?.scrollIntoView({ block: "nearest" });
    }
    workingIds.current = new Set(view.agents.filter((agent) => agent.status === "working").map((agent) => agent.id));
  }, [view.agents]);
  /**
   * 动效预算：只有最近 3 秒动过、且排在前 2 的节点才播循环动画。
   * 关掉动画时状态依旧靠颜色与角标表达（见补丁层的退让规则）。
   */
  const animatedIds = useMemo(() => new Set(animatedAgentIds(view.agents, now)), [view.agents, now]);
  /** 准入条件 → 卡在谁身上：没通过的那几条因此点得开。 */
  const gateTargets = useMemo(() => gateTargetsOf(view.agents, view.gate), [view.agents, view.gate]);
  /**
   * 左栏点名字 → 右栏把那个节点滚进视野。
   *
   * 反过来（右栏 → 左栏）在 TaskThread 里做；两处都只看 selectedId，
   * 谁也不必知道对方在滚动。
   */
  useEffect(() => {
    if (!selectedId) return;
    const host = boardRef.current;
    if (!host) return;
    const node = host.querySelector<HTMLElement>('[data-node="' + selectedId.replace(/"/g, '\\"') + '"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);
  const nextOf = (agentId: string): { name: string; label?: string } | null => nextByAgent[agentId] ?? null;

  /**
   * 每个人最近一次工具调用。
   *
   * 左栏在滚字的时候右栏却一动不动，是这个面板最常见的「像卡住了」——
   * 联动不能只挂子 Agent 的树：Director 自己的工具行也该在这张卡上走。
   */
  const pulseByAgent = useMemo(() => latestToolByAgent(view.stream), [view.stream]);

  const renderNode = (agent: CollabAgent): React.ReactNode => {
    const kids = kidsOf(agent.id);
    return (
      <div
        key={agent.id}
        className="slot"
        data-hot={hovered === agent.id ? "true" : "false"}
        data-state={agent.status}
        /* 派活（down·绿）或收工返还（up·蓝）：一次性播一颗沿轨道过线的点。 */
        data-flow={flowOf(agent, now) ?? "none"}
        /* 有交接去向的人常亮一条线：一次性光点划过之后，链路的形状仍留在板上。 */
        data-link={nextOf(agent.id) ? "true" : "false"}
        /* 申请上报：反向一小段琥珀回流（单次，不循环 —— 申请是事件不是状态）。 */
        data-request={awaiting?.has(agent.id) ? "true" : "false"}
        data-node={agent.id}
        tabIndex={-1}
        ref={(el) => {
          hitRefs.current[agent.id] = el;
        }}
      >
        <span className="tick" aria-hidden="true" />
        <span className="tap-label" aria-hidden="true">
          {agent.inbound ?? "recruit"}
        </span>
        {/* 待办落点：这个人就是那张未决提问的作者时，答案直接摆在卡下面。 */}
        {ask && ask.agentId === agent.id && ask.choices.length > 0 && (
          <AskChoices
            /* 最多 4 条：上下列后不再挤，但再多就是选项爆炸，超出不显示。 */
            choices={ask.choices.slice(0, 4)}
            onPick={(choice) => onDecide?.(choice)}
          />
        )}
        {/* 交接方向：一条沿导轨持续流动的短线（只有真的有去向才跑）。 */}
        {nextOf(agent.id) ? <span className="link-flow" aria-hidden="true" /> : null}
        {awaiting?.has(agent.id) ? <span className="ask-flow" aria-hidden="true" /> : null}
        <NodeCard
          agent={agent}
          tasks={tasks}
          crew={crewStateFor(crew, agent)}
          readOnly={readOnly}
          readOnlyReason={readOnlyReason}
          {...(onControlSeat ? { onControl: onControlSeat } : {})}
          caps={caps[agent.id] ?? []}
          selected={selectedId === agent.id}
          onSelect={onSelect}
          onHover={handleHover}
          now={now}
          gate={view.gate}
          recalls={recalls[agent.id] ?? 0}
          pulse={pulseByAgent[agent.id] ?? null}
          recent={toolsByAgent[agent.id] ?? null}
          awaiting={awaiting}
          denied={denied?.get(agent.id) ?? null}
          animated={animatedIds.has(agent.id)}
          fresh={agent.startedAt > 0 && now - agent.startedAt < 1_500}
          next={nextOf(agent.id)}
          parallel={kids.filter((kid) => kid.status === "working").length}
          {...(onZoom ? { onZoom } : {})}
        />
        {kids.length > 0 && <span className="stem" aria-hidden="true" />}
        {kids.length > 0 && <div className="kids">{kids.map(renderNode)}</div>}
      </div>
    );
  };

  return (
    <section className="board" aria-label={t("collab.board")}>
      <header className="board-head">
        <div className="board-title-wrap">
          <h2 className="board-title">任务流</h2>
          {/*
            元信息拆成「主 + 次」两行，并且**零值不显示**。
            原来是「5 nodes · 0 active · 0 files · 0 todo · 0 fail」—— 一整排 · 连接、
            一半是零，读起来像日志而不是像一块板子。规则：只报有值的那一项，
            全部为零时给一句人话（全部空闲 / 没有待办）。
          */}
          <p className="board-meta">
            {residentSeats} 个常驻席
            {seatCounts.temp > 0 ? "，" + seatCounts.temp + " 个临时" : ""}
            {seatCounts.fleet > 0 ? "，" + seatCounts.fleet + " 个外部" : ""}
            {activeNow > 0 ? "，" + activeNow + " 个在跑" : "，全部空闲"}
            {archived.length > 0 ? "，" + archived.length + " 个归队" : ""}
          </p>
          {view.pool && (() => {
            const cap = view.pool.cap;
            const ratio = cap > 0 ? 1 - view.pool.remaining / cap : 0;
            return (
              <p className="board-meta" data-pool-warn={ratio >= 0.8 ? "true" : "false"}>
                场预算 {fmtPoolTokens(view.pool.spent)} / {fmtPoolTokens(cap)}（已用 {Math.round(ratio * 100)}%）
                {ratio >= 0.8 ? " · 该收尾了" : ""}
              </p>
            );
          })()}
          <p className="board-sub" data-over={over ? "true" : "false"}>
            <i aria-hidden="true" />
            {boardSignals.length === 0
              ? emptyBoard
                ? /* 一个真席位都没有时，整棵树本来就不会有连线/传送点 ——
                     不说一句，板子读起来像「加载完了但坏了」。判据用 filled（剔掉空位）
                     而不是 counts.total：views 里那 4 张常驻空位让 counts.total 永远是 4，
                     于是从没派过活的面板说「没有待处理的事」，把「还没开始」读成「干完了」。 */
                  "还没有派活：右上「招募」加一个席位，或在左栏输入框直接写任务"
                : "没有待处理的事"
              : boardSignals.join("，")}
            {over && <b className="board-flag">超阈值</b>}
          </p>
        </div>
        <div className="legend" aria-label="状态图例">
          {(["working", "blocked", "thinking", "idle"] as const).map((key) => (
            <span key={key} className="legend-item">
              <i style={{ background: STATUS_COLOR[key] }} />
              {t(STATUS_KEY[key])}
            </span>
          ))}
        </div>
        {onToggleLive && (
          <button type="button" className="sim" aria-pressed={live} onClick={onToggleLive}>
            <i aria-hidden="true" data-live={live ? "true" : "false"} />
            {live ? t("collab.live.on") : t("collab.live.off")}
          </button>
        )}
      </header>

      <div className="board-body" ref={boardRef}>
        {recruit}

        <div className="flow">
          <div
            className="slot slot-dir"
            data-node={parent.id}
            tabIndex={-1}
            ref={(el) => {
              hitRefs.current[parent.id] = el;
            }}
          >
            <NodeCard
              agent={parent}
              tasks={tasks}
              crew={crewStateFor(crew, parent)}
              readOnly={readOnly}
              readOnlyReason={readOnlyReason}
              {...(onControlSeat ? { onControl: onControlSeat } : {})}
              caps={caps[parent.id] ?? []}
              selected={selectedId === parent.id}
              onSelect={onSelect}
              onHover={handleHover}
              now={now}
              gate={view.gate}
              recalls={recalls[parent.id] ?? 0}
              {...(onZoom ? { onZoom } : {})}
            />
          </div>

          {(roots.length > 0 || pending.length > 0) && (
            /* busy 档位交给 CSS：同时干活的卡一多，流光就该退成静态色环，
               否则整块板子变成跑马灯，反而看不出谁在动。 */
            <div className="bus" data-busy={shown.filter((agent) => agent.status === "working").length >= 4 ? "many" : "few"}>
              {/* 折叠行排在主线之前：它代表被收起来的那批空位，位置就是它们本来的位置。 */}
              {idleSeats.length > 0 && (
                <div key="seat-fold" className="seat-fold">
                  <button
                    type="button"
                    className="seat-fold-go"
                    aria-expanded={showSeats}
                    onClick={() => setShowSeats((open) => !open)}
                  >
                    <i aria-hidden="true" />
                    <span>预设席位 {idleSeats.length} 张 · 未招募</span>
                    <span className="seat-fold-act">{showSeats ? "收起" : "展开"}</span>
                  </button>
                  {showSeats && <div className="seat-fold-list">{idleSeats.map(renderNode)}</div>}
                </div>
              )}
              {visibleRoots.map(renderNode)}
              {pending.map((item) => (
                <div key={item.id} className="slot">
                  <span className="tick" aria-hidden="true" />
                  <span className="tap-label" aria-hidden="true">
                    recruit
                  </span>
                  <PendingNode
                    item={item}
                    {...(onApprovePending ? { onApprove: onApprovePending } : {})}
                    {...(onRejectPending ? { onReject: onRejectPending } : {})}
                  />
                </div>
              ))}
              {decomposing && (
                <div className="slot">
                  <span className="tick" aria-hidden="true" />
                  <span className="tap-label" aria-hidden="true">
                    decompose
                  </span>
                  <div className="node" data-variant="worker" data-pending="true" data-selected="false" role="status">
                    <span className="node-av" aria-hidden="true" />
                    <span className="node-text">
                      <span className="node-line">
                        <span className="node-name">正在拆任务</span>
                      </span>
                      <span className="node-log">读一遍黑板，把这件活拆成几条</span>
                    </span>
                    <span className="node-meta">
                      <span className="node-pct node-pct-none">—</span>
                      <span className="node-status" style={{ color: "#1D4ED8" }}>
                        Thinking
                      </span>
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {view.agents.length > 1 ? (
            <GateCard
              gate={view.gate}
              released={gateReleased}
              readOnly={readOnly}
              readOnlyReason={readOnlyReason}
              targets={gateTargets}
              onPick={onSelect}
              {...(onGateFix ? { onFix: onGateFix } : {})}
              {...(gateWaitNote ? { waitNote: gateWaitNote } : {})}
              {...(onGateRelease ? { onRelease: onGateRelease } : {})}
            />
          ) : null}

          {/*
            * Gate 是「整条泳道的终点」，必须排在所有节点之后。
            *
            * 原来它夹在节点卡列表中间（第 4 个节点与第 5 个之间）：第 5 个节点的卡片
            * 直接盖住了 Gate 的下半截，条件列表与「解除阻塞」按钮全被压在底下点不着。
            * 这里显式收口到列表末尾 —— 视觉上也不该出现「终点之后还有节点」。
            *
            * 同时加一条 CSS 兜底（app/collab-patches.css 的 .bus > .gate-slot { order }）：
            * 万一将来别的分支把 Gate 塞回中间，flex order 也会把它压到末尾。
            */}
          {/* 泳道终点：只报一个数就够了（tracks 与 handoffs 一直是同一个值）。 */}
          {view.handoffs.length > 0 && (
            <p className="bus-end">
              <span className="bus-end-dot" aria-hidden="true" />
              共 {view.handoffs.length} 条交接
            </p>
          )}

          {archived.length > 0 && (
            <ArchivedRow
              agents={archived}
              selectedId={selectedId}
              released={released}
              onSelect={onSelect}
            />
          )}
        </div>
      </div>

      {/*
        * 板尾改版：键位表折进一个「快捷键」入口，右侧只留交接计数。
        *
        * 上一版把五组 kbd 平铺成一行 9px 等宽字：336px 右栏里必然折行，30px 的固定
        * 高度又把它裁断，于是面板最底部留下「批 / 准 / 拒 / 绝」这样的半截字 ——
        * 一屏里最像"渲染坏了"的地方，恰好是最不重要的信息。键位是查得到就行的参考，
        * 不是常驻噪声；交接数才是这一轮的事实，单独成 chip 靠右。
        */}
      <footer className="board-foot">
        <details className="foot-help">
          <summary className="foot-help-go">
            <kbd aria-hidden="true">?</kbd>
            <span>{t("collab.footer.help")}</span>
          </summary>
          <ul className="foot-help-list">
            <li>
              <span className="foot-help-keys">
                <kbd>↑</kbd>
                <kbd>↓</kbd>
              </span>
              <span className="foot-help-act">{t("collab.footer.keyNodes")}</span>
            </li>
            <li>
              <span className="foot-help-keys">
                <kbd>⏎</kbd>
              </span>
              <span className="foot-help-act">{t("collab.footer.keyOpen")}</span>
            </li>
            <li>
              <span className="foot-help-keys">
                <kbd>N</kbd>
              </span>
              <span className="foot-help-act">{t("collab.footer.keyRecruit")}</span>
            </li>
            <li>
              <span className="foot-help-keys">
                <kbd>A</kbd>
              </span>
              <span className="foot-help-act">{t("collab.footer.keyApprove")}</span>
            </li>
            <li>
              <span className="foot-help-keys">
                <kbd>R</kbd>
              </span>
              <span className="foot-help-act">{t("collab.footer.keyReject")}</span>
            </li>
            <li>
              <span className="foot-help-keys">
                <kbd>esc</kbd>
              </span>
              <span className="foot-help-act">{t("collab.footer.keyClose")}</span>
            </li>
          </ul>
        </details>
        {/* 这里原本还有一格「N 条轨 · N 次交接」：tracks 与 handoffs 传的是同一个数（都是
            view.handoffs.length），同一句话里的两半永远相等，纯属重复的底栏装饰。 */}
        <span className="foot-meta">{t("collab.footer.tracks", { tracks: view.handoffs.length })}</span>
      </footer>

      {drawer}
    </section>
  );
}

/** 场预算数字的紧凑写法（与席位 budgetText 同一口径：>=1k 保留一位小数）。 */
function fmtPoolTokens(n: number): string {
  return n >= 1_000 ? Math.round(n / 100) / 10 + "k" : String(n);
}
