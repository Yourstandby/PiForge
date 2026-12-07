"use client";

/**
 * 协作界面（整块）：点标签栏右端的「协作」就切到这里。
 *
 * 两栏 = 设计稿的两栏：
 *   左：任务分配 / 汇报面板（TaskThread）—— 人往黑板派任务，agent 在板上认领/汇报；
 *   右：任务流板（CollabBoard）+ 招募条 + 详情抽屉。
 *
 * 数据仍然只有一条来源：lib/collab/model.ts 的视图模型 + 黑板。模型里没有落点的
 * 交互（归队 / 释放名额 / 召回 / 清单勾选 / 能力接入 / 头像与动效）在这里做成会话内
 * 状态，并在黑板上留一条记录 —— 按钮现在就可用，且每条动作都能被追溯。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoardAttachment, BoardKind } from "@contract/domains/board";
import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { LoopIterationBar } from "./LoopIterationBar";
import { displayName } from "@/lib/collab/seats.ts";
import {
  CAP_POOL,
  STATUS_COLOR,
  capPoolFor,
  defaultCaps,
  type CollabAgent,
  type CollabAvatar,
  type CollabCap,
  type CollabTask,
} from "@/lib/collab/model";
import {
  getMotionMode,
  setMotionMode,
  subscribeAvatarOverrides,
  type MotionMode,
} from "@/lib/collab/avatar-store";
import { parseSeatAssignment } from "@/lib/collab/assign";
import { abortSession, readThinkingLevel, setThinkingLevel } from "@/lib/collab/dispatch";
import { pickActiveAgents } from "./ActivityBar";
import { findSeat, seatBriefing, seatCapIds } from "@/lib/collab/team";
import { useI18n } from "../I18nProvider";
import { CapabilityPanel } from "./CapabilityPanel";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { AgentAvatar } from "./AgentAvatar";
import { choicesFromText, openQuestion, type DecisionChoice } from "@/lib/collab/decision";
import { RecruitBar, type PendingRecruit } from "./RecruitBar";
import { TaskThread, type FilterId } from "./TaskThread";

const STATUS_KEY = {
  working: "collab.status.working",
  blocked: "collab.status.blocked",
  thinking: "collab.status.thinking",
  idle: "collab.status.idle",
} as const;

export function CollabSurface({
  sessionId,
  cwd,
  reserving = false,
  reserveError = null,
  onRetryReserve,
  onOpenSession,
  onExit,
}: {
  sessionId: string | null;
  cwd: string | null;
  /** 正在向 host 预留空会话（新标签页切到协作的那一刻）。 */
  reserving?: boolean;
  /** 预留失败的原因：不能静默 —— 静默的失败看起来和「没点过」一模一样。 */
  reserveError?: string | null;
  onRetryReserve?: () => void;
  onOpenSession?: (sessionId: string) => void;
  /** 切回「单 Agent」：与标签栏那个开关共用一条状态链路。 */
  onExit?: () => void;
}) {
  const { t } = useI18n();
  if (!sessionId) {
    if (reserving) return <ReserveWaiting />;
    if (reserveError) {
      return (
        <ReserveFailed
          message={reserveError}
          {...(onRetryReserve ? { onRetry: onRetryReserve } : {})}
        />
      );
    }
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

/**
 * 预留会话的等待态。
 *
 * 冷启动那几秒里 host 正在装扩展、拉 MCP，界面上必须有个会动的、说明「是在等、
 * 不是坏了」的东西 —— 空的「还没有打开会话」放在这里正好相反：它读起来像是
 * 用户点错了。
 */
function ReserveWaiting() {
  const { t } = useI18n();
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-2 border-l border-[#E8EAEE] bg-white px-4 text-center">
      <span className="flex h-2.5 items-end gap-[2px]" aria-hidden="true">
        {[0, 1, 2].map((index) => (
          <span
            key={index}
            className="beat-bar w-[2px] rounded-sm bg-accent"
            style={{ height: "10px", animationDelay: `${index * 0.15}s` }}
          />
        ))}
      </span>
      <p className="text-[11.5px] font-medium text-[#5A6272]">
        {t("collab.reserving", { seconds })}
      </p>
      <p className="text-[10.5px] leading-4 text-[#9AA3B0]">{t("collab.reservingHint")}</p>
    </div>
  );
}

/**
 * 预留失败态。
 *
 * 以前这里是静默 catch，于是「host 版本旧了 / 路由没注册 / cwd 不可用」全都表现成
 * 那块「还没有打开会话」的空态 —— 用户只会觉得协作功能坏了、连原因都看不到。
 * 现在把真实原因摆出来，并给一个重试入口（重试是幂等的：拿不到 id 就再要不就是了）。
 */
function ReserveFailed({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-2 border-l border-[#E8EAEE] bg-white px-4 text-center">
      <p className="text-[11.5px] font-medium text-danger">{t("collab.reserveFailed")}</p>
      <p className="max-w-[420px] break-words text-[10.5px] leading-4 text-[#9AA3B0]">{message}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-md bg-[#F1F7FF] px-2 py-1 text-[11px] font-medium text-accent-strong transition-colors hover:bg-[#E3EEFE]"
        >
          {t("collab.reserveRetry")}
        </button>
      )}
    </div>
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
  /** 开发期探针：面板提交到首帧的真实耗时（生产构建里不跑）。 */
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    const start = performance.now();
    const frame = requestAnimationFrame(() => {
      console.debug("[collab] 提交 → 首帧 " + (performance.now() - start).toFixed(1) + "ms");
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const [live, setLive] = useState(true);
  const { view, board, now, error, post, dispatchState, agentRunning, warm } = useCollabWorkspace(sessionId, !live);
  const [pending, setPending] = useState<PendingRecruit[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [capsOpen, setCapsOpen] = useState(false);
  const [filter, setFilter] = useState<FilterId>("all");
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const [zoomId, setZoomId] = useState<string | null>(null);

  /* ---- 会话内交互状态：模型里没有落点，但设计稿有按钮 ---- */
  const [taskDone, setTaskDone] = useState<Record<string, boolean>>({});
  const [archivedIds, setArchivedIds] = useState<Record<string, boolean>>({});
  const [releasedIds, setReleasedIds] = useState<Record<string, boolean>>({});
  const [recalls, setRecalls] = useState<Record<string, number>>({});
  const [extraCaps, setExtraCaps] = useState<Record<string, CollabCap[]>>({});
  /**
   * 动效档位同样存在 localStorage：render 期直读会让 data-motion 在服务端与
   * 客户端首帧之间不一致（hydration mismatch）。统一走快照，服务端与首帧按
   * idle 渲染，hydration 后 React 立刻切到真实档位。
   */
  const motionMode = useSyncExternalStore(
    subscribeAvatarOverrides,
    getMotionMode,
    () => "idle" as MotionMode,
  );
  /** 派发之后、板上出现第一条回复之前的"拆解中"占位。 */
  const [decomposeAnchor, setDecomposeAnchor] = useState<number | null>(null);
  /** 派发后 75s 板上仍无新记录 → 疑似卡住，给一个"停掉这一轮"的出口。 */
  const [stuck, setStuck] = useState(false);

  /**
   * 拆解用 off，干活用原档位。
   *
   * 派发前把思考档位压到 off（拆解是判断优先级，不需要深度推理）；这一轮结束
   * （agents 推送把会话从 running 摘掉）立刻恢复进入面板前读到的档位。
   * 卸载时再兜一次，避免面板被直接关掉后把用户留在 off 上。
   */
  const previousThinking = useRef<string | null>(null);
  const loweredThinking = useRef(false);
  const wasRunning = useRef(false);

  const restoreThinking = () => {
    const previous = previousThinking.current;
    loweredThinking.current = false;
    if (previous && previous !== "off") void setThinkingLevel(sessionId, previous);
  };

  useEffect(() => {
    let cancelled = false;
    void readThinkingLevel(sessionId).then((level) => {
      if (!cancelled) previousThinking.current = level;
    });
    return () => {
      cancelled = true;
      if (loweredThinking.current) restoreThinking();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在换会话时重读
  }, [sessionId]);

  useEffect(() => {
    if (agentRunning) {
      wasRunning.current = true;
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    if (loweredThinking.current) restoreThinking();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restoreThinking 只读 ref
  }, [agentRunning]);
  /** 上一次派发过的 gate 阻塞项签名：同一组不再重复派发。 */
  const [lastGateFix, setLastGateFix] = useState<string | null>(null);

  const agents: CollabAgent[] = view.agents.map((agent) =>
    archivedIds[agent.id] ? { ...agent, state: "archived" as const } : agent,
  );
  const byId: Record<string, CollabAgent> = {};
  /** 在跑的席位：交给输入框上方的状态条。占位席位和终态的不进去。 */
  const activeAgents = pickActiveAgents(view.agents, now);
  const avatarsById: Record<string, CollabAvatar> = {};
  for (const agent of agents) {
    byId[agent.id] = agent;
    avatarsById[agent.id] = agent.avatar;
  }
  const boardView = { ...view, agents, byId };

  const tasks: CollabTask[] = view.tasks.map((task) => ({ ...task, done: taskDone[task.id] ?? task.done }));
  const capsOf = (agent: CollabAgent): CollabCap[] => {
    const recorded = view.caps[agent.id];
    if (recorded && recorded.length > 0) return [...recorded, ...(extraCaps[agent.id] ?? [])];
    /* 默认席位（以及接管了席位的同名真实 Agent）带固定能力声明。 */
    const ids = agent.capIds && agent.capIds.length > 0 ? agent.capIds : findSeat(agent.name) ? seatCapIds(agent.name) : null;
    if (ids) {
      return ids.flatMap((id) => {
        const decl = CAP_POOL.find((item) => item.id === id);
        return decl ? [{ agentId: agent.id, kind: decl.kind, id: decl.id, label: decl.label, granted: true }] : [];
      });
    }
    return [...defaultCaps(agent.seat, agent.id), ...(extraCaps[agent.id] ?? [])];
  };
  const capsByAgent: Record<string, CollabCap[]> = {};
  for (const agent of agents) capsByAgent[agent.id] = capsOf(agent);

  /* esc 逐层关闭：先放大视图，再详情抽屉 —— 页脚与 z-foot 都这么写。 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (zoomId) {
        setZoomId(null);
        return;
      }
      if (selectedId) setSelectedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomId, selectedId]);

  const selected = selectedId ? byId[selectedId] ?? null : null;
  const children = agents.slice(1);
  const parent = agents[0]!;
  const projectName = cwd ? (cwd.split(/[\\/]/).filter(Boolean).pop() ?? "") : "";
  const stack = agents.slice(0, 6);
  const extra = agents.length - stack.length;
  const notice =
    stuck
      ? "派发后 75s 板上没有新记录，这一轮可能卡住了"
      : dispatchState.state === "sending"
      ? agentRunning
        ? "已写入黑板，正在唤醒主 Agent…"
        : "会话未运行，正在冷启动（首次约 1–2 分钟）…"
      : dispatchState.state === "sent"
        ? dispatchState.mode === "follow_up"
          ? "主 Agent 正在跑 · 这条已排队" +
            (dispatchState.queued ? "（第 " + dispatchState.queued + " 条）" : "") +
            "，本轮结束自动开跑"
          : "已派发 · 主 Agent 开始处理"
        : dispatchState.state === "error"
          ? dispatchState.message ?? "派发失败"
          : null;
  const zoomed = zoomId ? byId[zoomId] ?? null : null;

  /**
   * 解除阻塞写的是指令（task），不是提问（question）。
   *
   * 用 question 会自锁：gate 的 quiet 条件数「未决提问」，这条指令本身就是一条
   * question，于是按一次 gate 就多一条未决，永远打不开。
   */
  const gateFix = () => {
    /* 同一组阻塞项只派发一次：连点「解除阻塞」不该把同一条指令刷进黑板、
       也不该反复唤醒 Agent（上一版就是这么刷出 #5/#6/#7 的）。 */
    const key = view.gate.blockedBy.join("|");
    if (lastGateFix === key) return;
    setLastGateFix(key);
    const items = view.gate.blockedBy.map((id) => t("collab.gate." + id as never)).join(" · ");
    /**
     * 发 note 而不是 task：这是机器生成的催办，不是人派的活。
     * 以前写 task 时，面板会把它当成一条带活的任务记录，子 Agent 读到"gate 还阻塞在
     * 这些条件上"就照着去干活，派活兜底也跟着拉了一批 Coder（见黑板 #42~#48）。
     */
    send(t("collab.gate.fixPrefix") + " " + items, "note");
  };
  const gateRelease = () => send(t("collab.gate.releasePost"), "answer");

  /**
   * 招募席位走 fleet（herdr.spawn），不是一次性 subagent。
   * 席位是常驻角色：fleet agent 能被 message 续问、保留上下文，改动直接落在
   * 当前工作区；subagent 跑完即回收，人对它说"接着改"就没法接了。
   */
  const spawnRecruit = async (target: { name: string; task: string }) => {
    if (!cwd) throw new Error("no cwd");
    const response = await fetch("/api/herdr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "spawn", name: target.name, task: target.task, cwd }),
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
  };

  /** 人写的记录：写板 + 唤醒主 Agent（机器记录不派发）。 */
  const send = (text: string, kind: BoardKind, attachments?: readonly BoardAttachment[]) => {
    setPosting(true);
    setPostError(null);
    void (async () => {
      /* 拆解轮次压到 off；本轮结束由 agentRunning 回落恢复原档位。 */
      if (previousThinking.current === null) previousThinking.current = await readThinkingLevel(sessionId);
      if (previousThinking.current && previousThinking.current !== "off") {
        await setThinkingLevel(sessionId, "off");
        loweredThinking.current = true;
      }
      return post(text, kind, undefined, { dispatch: true, attachments });
    })()
      .then((result) => setDecomposeAnchor(result.entry?.seq ?? null))
      .catch((cause: unknown) => {
        setPostError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => setPosting(false));
  };

  /**
   * 待批准席位：批准即派生，拒绝只留结论。
   * 卡不删行 —— 就地变绿/变灰，人一眼看到「刚才那条批了」。
   */
  const approvePending = (item: PendingRecruit) => {
    setPending((previous) =>
      previous.map((row) => (row.id === item.id ? { ...row, decision: "approved" as const } : row)).slice(-8),
    );
    void spawnRecruit({ name: item.name, task: item.task }).catch(() => undefined);
  };
  const rejectPending = (item: PendingRecruit) => {
    setPending((previous) =>
      previous.map((row) => (row.id === item.id ? { ...row, decision: "rejected" as const } : row)).slice(-8),
    );
  };

  /**
   * 还挂在板上的提问 → 一行可点的候选答案。
   *
   * 抠不出选项时给两个通用出口（继续 / 等我补充）：空白的选择框比没有框更让人不敢点，
   * 而这两句恰好是模型最需要的两种放行。
   */
  const askEntry = openQuestion(board);
  const decision = askEntry
    ? {
        question: askEntry.text,
        choices: ((): DecisionChoice[] => {
          const parsed = choicesFromText(askEntry.text);
          if (parsed.length > 0) return parsed;
          return [
            { id: "go", label: t("collab.decision.goAhead") },
            { id: "hold", label: t("collab.decision.holdOn") },
          ];
        })(),
      }
    : null;
  /** 选了就走答复路径：写回黑板 + 唤醒主 Agent，和人在输入框里打一句是同一件事。 */
  const decideQuestion = (choice: DecisionChoice) => {
    send(choice.label, "answer");
  };

  /** 机器记录：只写黑板，不唤醒 Agent。 */
  const record = (text: string, kind: BoardKind, refs?: string[]) => {
    void post(text, kind, refs).catch((cause: unknown) => {
      setPostError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  const toggleTask = (task: CollabTask) => {
    setTaskDone((previous) => ({ ...previous, [task.id]: !task.done }));
  };

  const archiveAgent = (agent: CollabAgent) => {
    setArchivedIds((previous) => ({ ...previous, [agent.id]: true }));
    record("归队 " + agent.name, "note");
  };
  const recallAgent = (agent: CollabAgent) => {
    setArchivedIds((previous) => ({ ...previous, [agent.id]: false }));
    setRecalls((previous) => ({ ...previous, [agent.id]: (previous[agent.id] ?? 0) + 1 }));
    record("重新召回 " + agent.name, "note");
  };
  const releaseAgent = (agent: CollabAgent) => {
    setReleasedIds((previous) => ({ ...previous, [agent.id]: true }));
    record("释放名额 " + agent.name, "note");
  };
  /**
   * 钉住保留。
   *
   * 这不是界面状态：它决定 Host 该不该回收这位的明细（工具调用 / 思考 / 输出尾巴），
   * 所以必须真的打到 Host，不能只改本地 map —— 只改本地的话，人以为钉住了，
   * 后台照样把记录收干净。
   *
   * 主席位没有 SubagentView，跳过；失败往上抛，抽屉把开关翻回来并显示原因。
   */
  const pinAgent = async (agent: CollabAgent, pinned: boolean) => {
    if (agent.seat !== "subagent") return;
    const response = await fetch("/api/subagents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "resident", id: agent.id, resident: pinned }),
    });
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!response.ok || data.error) {
      throw new Error(data.error ?? "HTTP " + response.status);
    }
    record((pinned ? "钉住保留 " : "取消钉住 ") + agent.name, "note", ["pin:" + agent.id]);
  };
  const resolveAgent = (agent: CollabAgent) => {
    record("解除阻塞 " + agent.name, "task");
  };
  const reassignAgent = (agent: CollabAgent) => {
    record("重新分配 " + agent.name, "note");
  };

  const grantCap = (agent: CollabAgent, cap: CollabCap, granted: boolean) => {
    const ref = "cap:" + agent.id + ":" + cap.kind + ":" + cap.id;
    void post(granted ? "授予 " + cap.kind + " " + cap.id + " · " + agent.name : "撤销 " + cap.kind + " " + cap.id + " · " + agent.name, "grant", granted ? [ref] : [ref, "revoke"]).catch(() => undefined);
  };
  const attachCap = (agent: CollabAgent, cap: CollabCap) => {
    setExtraCaps((previous) => ({
      ...previous,
      [agent.id]: [...(previous[agent.id] ?? []), { ...cap, agentId: agent.id, granted: true }],
    }));
    grantCap(agent, cap, true);
  };
  const detachCap = (agent: CollabAgent, cap: CollabCap) => {
    setExtraCaps((previous) => ({
      ...previous,
      [agent.id]: (previous[agent.id] ?? []).filter((item) => item.id !== cap.id),
    }));
    grantCap(agent, cap, false);
  };

  /** 头像本身存在本机（avatar-store）；这里只在黑板上留一条记录。 */
  const uploadAvatar = (agent: CollabAgent) => {
    record("更换头像 " + agent.name, "note");
  };

  const changeMotion = (mode: MotionMode) => {
    setMotionMode(mode);
  };

  /**
   * 席位派活：黑板上一出现 assign:<seat>（或 @seat），就把该席位真的拉起来干活。
   * 同名真实 Agent 已经在场时跳过 —— 它就是这个席位的接替者，不需要再拉一个。
   */
  /** 卡住看门狗：派发后 75 秒板上没有任何新记录，就认为这一轮没在推进。 */
  useEffect(() => {
    if (decomposeAnchor === null) {
      setStuck(false);
      return;
    }
    const timer = setTimeout(() => setStuck(true), 75_000);
    return () => clearTimeout(timer);
  }, [decomposeAnchor]);

  /**
   * 板上出现了派发之后的记录（或被判失败），"拆解中"占位就撤掉；
   * 主 Agent 已经在跑工具也算拆解结束 —— 以前只看黑板，它一轮长回答写完才落板，
   * 占位就挂在那里假装还在读板。
   */
  const parentId = `session:${sessionId}`;
  useEffect(() => {
    if (decomposeAnchor === null) return;
    if (dispatchState.state === "error") {
      setDecomposeAnchor(null);
      return;
    }
    if (board.some((entry) => entry.seq > decomposeAnchor)) {
      setDecomposeAnchor(null);
      return;
    }
    if (
      view.stream.some(
        (item) => item.authorId === parentId && item.kind === "tool" && item.at > decomposeAnchor,
      )
    ) {
      setDecomposeAnchor(null);
    }
  }, [board, decomposeAnchor, dispatchState.state, view.stream, parentId]);

  const spawnedAssignments = useRef<Set<number>>(new Set());
  useEffect(() => {
    for (const entry of board) {
      if (spawnedAssignments.current.has(entry.seq)) continue;
      const assignment = parseSeatAssignment(entry);
      if (!assignment) continue;
      spawnedAssignments.current.add(entry.seq);
      const seat = findSeat(assignment.seatId);
      if (!seat) continue;
      const taken = agents.some(
        (agent) => !agent.placeholder && agent.name.toLowerCase() === seat.name.toLowerCase(),
      );
      if (taken) continue;
      void spawnRecruit({ name: seat.name, task: seatBriefing(seat, assignment.text) }).catch(() => undefined);
    }
  }, [board, agents, spawnRecruit]);

  return (
    /* 这一层是 flex 行里的一个 flex item：不给 flex-1 / w-full 时它按 max-content
       撑开，两栏只占「内容想要多宽」那么宽，右边剩下的就是一片空白。 */
    <div className="pf-collab relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col">
      <div className="app" data-motion={motionMode}>
        <header className="top">
          <span className="brand">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="12" height="12">
                <path d="M8 1.6 14 5v6l-6 3.4L2 11V5z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                <path d="M8 8v6.4M8 8l6-3M8 8 2 5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" opacity="0.55" />
              </svg>
            </span>
            <span className="brand-name">PiForge</span>
          </span>
          <nav className="crumbs" aria-label={t("collab.workspace")}>
            {projectName && (
              <>
                <span className="crumb">{projectName}</span>
                <span className="crumb-sep" aria-hidden="true">
                  ›
                </span>
              </>
            )}
            {/* 席位名固定为 Director，会话身份跟在后面：多个对话并排时一眼认出是哪一个。 */}
            <span className="crumb">{displayName(parent, { scoped: true })}</span>
          </nav>
          <LoopIterationBar cwd={cwd} />
          <span className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCapsOpen((value) => !value)}
              aria-pressed={capsOpen}
              className={
                "h-5 rounded-[6px] border px-1.5 text-[10px] leading-none transition-colors " +
                (capsOpen
                  ? "border-[#C7CBF5] bg-[#F7F8FE] text-[#4F46E5]"
                  : "border-[#E1E6EE] text-[#4B5563] hover:bg-[#F2F3F6]")
              }
            >
              {t("collab.caps.button")}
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
          {/* 设计稿最右边这一簇（run-count 的 margin-left:auto 把它们推到末尾）：
              席位计数 → 面板块 → 在场 agent 头像堆叠。中间不留断口，
              否则两处 auto 会把空白劈成两半，整簇悬在栏中间。
              原来这里是 .run-state（绿点 + running/paused 文案），它和输入框上方
              的 .activity-bar 说的是同一件事，顶栏留一句重复的话没有信息量；
              换成「正在跑 / 总席位」的紧凑数字，跑道上有谁仍由 activity-bar 负责。 */}
          <span className="run-count" title={t("collab.status.working")}>
            <i aria-hidden="true" data-live={view.counts.working > 0 ? "true" : "false"} />
            {view.counts.working}/{view.counts.total}
          </span>
          <span className="demo-badge">{t("collab.workspace")}</span>
          <span className="stack" aria-label={t("collab.onStage")}>
            {stack.map((agent) => (
              <span key={agent.id} className="stack-av">
                <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={20} />
              </span>
            ))}
            {extra > 0 && <span className="stack-more">+{extra}</span>}
          </span>
        </header>

        <div className="split">
          <TaskThread
            cwd={cwd}
            sessionId={sessionId}
            groups={view.groups}
            filter={filter}
            onFilterChange={setFilter}
            onPost={send}
            onWarm={warm}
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
            decision={decision}
            onDecide={decideQuestion}
            onApprovePending={approvePending}
            onRejectPending={rejectPending}
            selectedId={selectedId}
            blockedAuthors={agents.filter((agent) => agent.status === "blocked").map((agent) => agent.id)}
            /* 与左栏（CollabStream）共用同一份立绘：同一个人在两边长得一样。 */
            avatars={avatarsById}
            activeAgents={activeAgents}
            now={now}
            onStopAgent={(agentId) => {
              void abortSession(agentId).then(() => setStuck(false));
            }}
            onPick={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
            notice={notice}
            noticeTone={dispatchState.state === "error" || stuck ? "error" : "info"}
            {...(dispatchState.state === "error" && onExit
              ? { noticeAction: { label: "去单 Agent 唤醒", onClick: onExit } }
              : stuck
                ? {
                    noticeAction: {
                      label: "停掉这一轮",
                      onClick: () => {
                        void abortSession(sessionId).then(() => {
                          setStuck(false);
                          setDecomposeAnchor(null);
                        });
                      },
                    },
                  }
                : {})}
          />
          <CollabBoard
            view={boardView}
            now={now}
            selectedId={selectedId}
            onSelect={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
            onZoom={setZoomId}
            onGateFix={gateFix}
            onGateRelease={gateRelease}
            pending={pending}
            /* 批准/拒绝不再直接删行：卡片留在原地变绿/变灰，人一眼看到「刚才那批批了」。
               只保留最近 8 条，避免越攒越多。 */
            onApprovePending={approvePending}
            onRejectPending={rejectPending}
            live={live}
            onToggleLive={() => setLive((value) => !value)}
            decomposing={decomposeAnchor !== null && !stuck}
            tasks={tasks}
            caps={capsByAgent}
            recalls={recalls}
            released={releasedIds}
            drawer={
              selected && (
                <>
                  {/* 设计稿的 .dr-scrim：点遮罩关抽屉。少了它，抽屉一开就只剩 esc 与 ✕ 两个出口。 */}
                  <div className="dr-scrim" onClick={() => setSelectedId(null)} aria-hidden="true" />
                  <CollabDrawer
                    agent={selected}
                    agents={children}
                    stream={view.stream.filter((item) => item.authorId === selected.id)}
                    now={now}
                    gate={view.gate}
                    tasks={tasks}
                    caps={capsByAgent[selected.id] ?? []}
                    pool={capPoolFor(capsByAgent[selected.id] ?? [])}
                    recalls={recalls[selected.id] ?? 0}
                    released={Boolean(releasedIds[selected.id])}
                    motionMode={motionMode}
                    onMotionMode={changeMotion}
                    onToggleTask={toggleTask}
                    onArchive={archiveAgent}
                    onRecall={recallAgent}
                    onRelease={releaseAgent}
                    onResolve={resolveAgent}
                    onReassign={reassignAgent}
                    onGrant={(cap, granted) => grantCap(selected, cap, granted)}
                    onAttach={(cap) => attachCap(selected, cap)}
                    onDetach={(cap) => detachCap(selected, cap)}
                    onUploadAvatar={() => uploadAvatar(selected)}
                    onPin={pinAgent}
                    onZoom={() => setZoomId(selected.id)}
                    onClose={() => setSelectedId(null)}
                    onLocate={(agentId) => setSelectedId(agentId)}
                    {...(onOpenSession ? { onOpenSession } : {})}
                  />
                </>
              )
            }
            recruit={
              <RecruitBar
                cwd={cwd}
                agents={agents}
                pending={pending}
                onPendingChange={setPending}
                onSpawn={spawnRecruit}
              />
            }
          />
        </div>

        <footer className="flex h-7 shrink-0 items-center gap-2 border-t border-[#E8EAEE] bg-white px-3 font-mono text-[9px] text-[#9AA3B0]">
          <span className="truncate">{t("collab.footer.ops")}</span>
          <span className="ml-auto shrink-0">
            {t("collab.footer.tracks", { tracks: view.handoffs.length, handoffs: view.handoffs.length })}
          </span>
        </footer>

        {capsOpen && <CapabilityPanel cwd={cwd} onClose={() => setCapsOpen(false)} />}

        {zoomed && (
          <div className="zscrim" onClick={() => setZoomId(null)} aria-hidden="true">
            <div
              className="zbox"
              role="dialog"
              aria-modal="true"
              aria-label={t("collab.zoom.title") + " " + zoomed.name}
              onClick={(event) => event.stopPropagation()}
            >
              <header className="z-head">
                <div className="z-title-wrap">
                  <h3 className="z-title">{zoomed.name}</h3>
                  <p className="z-sub">
                    {zoomed.role ?? zoomed.task}
                  </p>
                </div>
                <button type="button" className="z-close" onClick={() => setZoomId(null)} aria-label={t("common.close")}>
                  ✕
                </button>
              </header>
              <div className="z-stage">
                <AgentAvatar id={zoomed.id} avatar={zoomed.avatar} status={zoomed.status} size={252} />
              </div>
              <dl className="z-meta">
                <div className="z-row">
                  <dt>模型</dt>
                  <dd>{zoomed.avatar.illusId} · 拟人（非官方）</dd>
                </div>
                <div className="z-row">
                  <dt>状态</dt>
                  <dd>
                    <i className="z-dot" aria-hidden="true" style={{ background: STATUS_COLOR[zoomed.status] }} />
                    {t(STATUS_KEY[zoomed.status])}
                  </dd>
                </div>
                <div className="z-row">
                  <dt>进度</dt>
                  <dd>{zoomed.progress}%</dd>
                </div>
              </dl>
              <p className="z-foot">
                双击任意头像放大 · <kbd>esc</kbd> 关闭
              </p>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
