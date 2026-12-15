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
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BoardAttachment, BoardKind } from "@contract/domains/board";
import { useCollabWorkspace } from "@/hooks/useCollabWorkspace";
import { LoopIterationBar } from "./LoopIterationBar";
import { useLoopEnabled } from "@/hooks/useLoopEnabled";
import { displayName } from "@/lib/collab/seats.ts";
import { gateFixDraft } from "@/lib/collab/gate-fix";
import {
  CAP_LABELS,
  capPoolFor,
  capsFromInstalled,
  dedupeCaps,
  defaultCaps,
  type CollabAgent,
  type CollabAvatar,
  type CollabCap,
  type CollabCapDecl,
  type CollabTask,
  GATE_RELEASED_REF,
  liveCounts,
  recallRef,
  releaseRef,
} from "@/lib/collab/model";
import {
  getMotionMode,
  setMotionMode,
  subscribeAvatarOverrides,
  type MotionMode,
} from "@/lib/collab/avatar-store";
import { mentionRefs } from "@/lib/collab/assign";
import {
  DISPATCH_FAILED_REF,
  DISPATCH_MISS_REF,
  pendingSeatMisses,
  pendingSeatSpawns,
  seatFailText,
  seatMissText,
} from "@/lib/collab/seat-spawn";
import { abortSession, humanizeDispatchError, readThinkingLevel, sendCollabLane, setThinkingLevel, stopCollabAgent } from "@/lib/collab/dispatch";
import { decisionKeyRef, resolveDecisions } from "@/lib/collab/decision-key";
import type { MergeAuthority, TaskDeliveryMode } from "@/lib/collab/task-brief";
import { useCollabHealth, type CollabHealth, type CrewStateView } from "@/hooks/useCollabHealth";
import { planStrip } from "@/lib/collab/plan-strip";
import { ReadOnlyBanner, readOnlyReason } from "./ReadOnlyBanner";

/**
 * 回答提问时自动带上的 `resolve:<key>`。
 *
 * 取**最近一条还开着、且带 key** 的决策 —— 那就是人正在答的那个。没有 key 的提问
 * 不需要它（人回话本来就会关掉最近一条）；而带 key 的提问如果没人点名，就会一直挂着，
 * 面板上「N 个待回答」永远不减少。
 */
/** 空 crew 用同一个冻结常量：`?? {}` 每次渲染都是新对象，会把 NodeCard 的 memo 打穿。 */
const EMPTY_CREW: Record<string, CrewStateView> = Object.freeze({});

function crewOf(health: CollabHealth | null): Record<string, CrewStateView> {
  return health?.crew ?? EMPTY_CREW;
}

function decisionAnswerRefs(board: Parameters<typeof resolveDecisions>[0]): string[] {
  const { open } = resolveDecisions(board);
  for (let at = open.length - 1; at >= 0; at -= 1) {
    const key = open[at]?.key;
    if (key) return [decisionKeyRef(key)];
  }
  return [];
}
import { pickActiveAgents } from "./ActivityBar";
import { latestToolByAgent } from "@/lib/collab/selectors";
import { LaneSwitch } from "./LaneSwitch";
import { SuperagentChip, SuperagentCardHost, SuperagentDisabledHelp } from "./SuperagentCard";
import { fetchSuperagentCard, setSuperagentPaused } from "@/lib/superagent-client";
import type { SuperagentCardResult } from "@contract/domains/superagent";
import { laneModeOf } from "@/lib/collab/lane";
import { deriveProgress, type ProgressPhase } from "@/lib/collab/progress";
import { aggregateUsage } from "@/lib/collab/usage";
import { getCollabUi, useCollabUi } from "@/hooks/useCollabUiMemory";
import { openPeopleRequests, quotaDenialsByAuthor } from "@/lib/collab/people-request";
import { useCollabSelection } from "@/hooks/useCollabSelection";
import { useSessionMeters } from "@/hooks/useSessionMeters";
import { useUpstreamUsage } from "@/hooks/useUpstreamUsage";
import { CollabUsageStrip } from "./CollabUsageStrip";
import { findSeat, seatBriefing, seatCapIds } from "@/lib/collab/team";
/* seatTargetOf 在 seat-spawn.ts：那里面已经有 pendingSeatSpawns / 失败幂等账本，
   派活这件事只有一处判据，不在组件里另写一套正则。 */
import { seatTargetOf } from "@/lib/collab/seat-spawn";
import { useI18n } from "../I18nProvider";
import { CapabilityPanel } from "./CapabilityPanel";
import { CollabBoard } from "./CollabBoard";
import { CollabDrawer } from "./CollabDrawer";
import { AgentAvatar } from "./AgentAvatar";
import { choicesForQuestion, openQuestion, type DecisionChoice } from "@/lib/collab/decision";
import { RecruitBar, type PendingRecruit } from "./RecruitBar";
import { TaskThread, type FilterId } from "./TaskThread";

export function CollabSurface({
  sessionId,
  memoryKey,
  cwd,
  reserving = false,
  reserveError = null,
  onRetryReserve,
  onOpenSession,
  onExit,
}: {
  sessionId: string | null;
  cwd: string | null;
  /**
   * 现场记忆的键（标签 key）。
   *
   * 不能用 sessionId：新标签在第一条消息之前没有会话 id，用它当键会一路落到
   * EMPTY 上 —— 每次切回来都像从没记过，也就是人看到的「界面被还原」。
   */
  memoryKey?: string | null;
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
      memoryKey={memoryKey}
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
  memoryKey = null,
}: {
  sessionId: string;
  cwd: string | null;
  onOpenSession?: (sessionId: string) => void;
  onExit?: () => void;
  /** 现场记忆的键（标签 key）：sessionId 在建会话前是 null，不能当键。 */
  memoryKey?: string | null;
}) {
  const { t } = useI18n();
  /* 实验开关（设置里 loopEnabled，默认关）：关着时迭代条整块收起。 */
  const loopEnabled = useLoopEnabled();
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
  /* cwd 给了才去拉项目工卡（seat-config）：读不到就按出厂默认，不算错误。 */
  const { view, board, seats, now, error, post, dispatchState, agentRunning, parentStreaming, plan, warm } =
    useCollabWorkspace(sessionId, !live, cwd ?? undefined);

  /**
   * 工作区健康（锁 / 心跳 / worker 状态行）。
   *
   * 20 秒拉一次，与推送通道无关：锁是低频事实，心跳本来每 12 秒才动。它决定的是
   * 「派活和合并能不能点」—— 后端早就会拒，但拒绝只表现为一次静默失败。
   */
  /**
   * sessionId 必须一起传：锁的判据是 (pid, sessionId)，只比 pid 的话同一个 Host 里的
   * 第二个会话会被判成「锁是我自己的」—— 正是那条「两个会话同时派 = 不可回滚混写」
   * 想拦、而实际上一直放行的情形。
   */
  const { health, setGuard } = useCollabHealth(cwd ?? null, sessionId);
  /**
   * 已被点名关闭的决策 key → 关它的 seq。
   *
   * 用后端的 resolveDecisions，不在这里另写一套扫法：`resolve:<key>` 的语义
   * （谁关的、人回话算不算关、模型答非所问算不算）都收在那一个函数里，面板只负责显示。
   */
  const closedDecisionKeys = Object.fromEntries(
    resolveDecisions(board).resolvedKeys.map((row) => [row.key, row.seq]),
  );
  /**
   * 底栏那一行的计量：与单 Agent 的 UsageStrip 同源（lib/collab/session-meters）。
   * 上游额度按会话当前 provider 查 —— provider 来自一次 get_state，拿不到就不查。
   */
  const sessionMeters = useSessionMeters(sessionId, agentRunning);
  const upstreamUsage = useUpstreamUsage(sessionMeters.providerId, {
    enabled: sessionMeters.providerId !== null,
  });
  /**
   * 泳道默认跟随：进协作界面就把会话推到协作泳道。
   *
   * 以前这里故意不切，结果「进了协作面板，Director 还揣着 edit/write/bash」——
   * 界面和工具集对不上，人自然以为开关没接上。现在默认跟随：协作界面 = 协作泳道，
   * 这是这个视图的名字。切标签回来会再跟随一次，同一个标签**换了会话**也要跟随。
   *
   * 三个细节：
   *   1. allowDirty：工作区脏是常态，而进协作只是**裁**工具，不会多出一条并行改
   *      文件的泳道 —— 用 dirty 把人挡回去，等于这个默认值从不生效；
   *   2. busy 会重试：主 Agent 正在跑时切泳道要等这一轮结束，直接失败等于白点；
   *   3. 最终失败要写在按钮下方（laneFollowNotice），不能静默留在单 Agent 泳道。
   */
  /**
   * 记「哪个会话已经跟随过」，不是布尔。
   *
   * 用布尔时，同一个标签从侧栏点了另一个对话（sessionId 变了但组件不重挂）就再也不会
   * 跟随 —— 新会话照旧留在单 Agent 泳道，而人以为进了协作界面就已经是协作。
   */
  const laneFollowed = useRef<string | null>(null);
  const [laneFollowNotice, setLaneFollowNotice] = useState<string | null>(null);
  useEffect(() => {
    /**
     * 人手动选过的泳道优先：这是「默认跟随」唯一让位的地方。
     * 读的是标签级记忆（切标签不丢），所以按了「单 Agent」之后来回切标签
     * 也不会被推回协作。
     */
    if (getCollabUi(memoryKey).lane) return;
    if (laneFollowed.current === sessionId) return;
    laneFollowed.current = sessionId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const tick = () => {
      if (cancelled) return;
      attempt += 1;
      void sendCollabLane(sessionId, "collab", { allowDirty: true })
        .then((result) => {
          if (cancelled || result.ok) return;
          /* 主 Agent 在跑：3 秒后再试，最多两分钟。 */
          if (result.reason === "busy" && attempt < 40) {
            timer = setTimeout(tick, 3000);
            return;
          }
          setLaneFollowNotice(
            result.reason === "busy"
              ? "模式仍停在单 Agent：主 Agent 一直在跑，等这一轮结束按一下「协作」"
              : "模式没能切到协作：" + (result.reason ?? "未知原因"),
          );
        })
        .catch((cause: unknown) => {
          if (!cancelled) {
            setLaneFollowNotice(
              "模式没能切到协作：" + (cause instanceof Error ? cause.message : String(cause)),
            );
          }
        });
    };
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    /* memoryKey 也进依赖：会话建好时标签换身份（key 变）但不重挂面板，
       这时要按新的键重新看一眼「人有没有手动选过」。 */
  }, [sessionId, memoryKey]);
  /**
   * 切标签的记忆：CollabSurface 在 Workbench 里是条件渲染，切走就卸载，
   * useState 全归零 —— 人切一下对话回来，抽屉、筛选、草稿、派活进度全被还原。
   * 现场数据（选中谁 / 筛哪档 / 草稿 / 派发锚点）挪进按标签存的模块级 Map。
   */
  /* 记忆键用 tabKey：新标签在首条消息前 sessionId 还是 null，用 sessionId 存就会
     一路落到 EMPTY 上（每次都像没记过），切回来照样还原。 */
  const [remembered, remember] = useCollabUi(memoryKey);
  const [pending, setPending] = useState<PendingRecruit[]>([]);
  /* 选中态收进 hook：左栏/右栏/抽屉只操作「选中谁」，不必彼此知道。 */
  /**
   * 驻场卡片：只读快照 + 一个暂停开关。
   * 数据（顺序/文案/上限/tone）由 Host 的 cardOf() 产出，这里只取和转交；
   * 未启用时接口回 { enabled: false }，卡片自己 return null —— 不留占位、不画红条。
   */
  const [superagentCard, setSuperagentCard] = useState<SuperagentCardResult | undefined>(undefined);
  /** 默认收纳：健康时它只该在视线边缘，铺开是人的主动选择（选中状态只活在这个组件里）。 */
  const [superagentOpen, setSuperagentOpen] = useState(false);
  /* chip 与浮层在同一个锚点里：两处要同一个 id，所以在这里生成一次下发。
     useId 而不是写死 —— 同一页可能有两块协作面（预览 + 真实会话）。 */
  const superagentPanelId = useId();
  /* 浮层的锚点：点外面要判断"在不在浮层里"，就得有一个包含 chip + 浮层的节点。 */
  const superagentAnchorRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    let stopped = false;
    const load = () => {
      // 上 auto 之前一直是 observe：卡片会显示"它会接什么"，包括"还没看到值得接的单"。
      fetchSuperagentCard({ mode: "observe", sessionId })
        .then((card) => { if (!stopped) setSuperagentCard(card); })
        .catch((error: unknown) => {
          // 不静默：404 说明跑的是旧构建（没有 /api/superagent 这条路由）。
          if (process.env.NODE_ENV !== "production") console.debug("[superagent] 卡片拉取失败:", error);
          if (!stopped) setSuperagentCard(undefined);
        });
    };
    load();
    // 与 watchdog.status 同节奏：10 秒一次，别跟 collab 主循环绑。
    const timer = setInterval(load, 10_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [sessionId]);
  /* 浮层脱流、不占版面，但焦点必须跟进去 —— 否则 Tab 还留在顶栏，Esc 也没有明确的归还点。
     三条关闭路径：再点 chip、Esc、点浮层外面（pointerdown 而不是 click，否则打开那一下会立刻关）。 */
  useEffect(() => {
    if (!superagentOpen) return;
    const anchor = superagentAnchorRef.current;
    if (!anchor) return;
    const panel = anchor.querySelector<HTMLElement>(".sa-pop");
    const focusable = panel?.querySelector<HTMLElement>(
      "button, [href], input, select, textarea, [tabindex='0']",
    );
    (focusable ?? panel)?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (anchor.contains(event.target as Node)) return;
      setSuperagentOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setSuperagentOpen(false);
      anchor.querySelector<HTMLElement>("button")?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [superagentOpen]);
  const selection = useCollabSelection(remembered.selectedId);
  const selectedId = selection.selectedId;
  const setSelectedId = selection.setSelectedId;
  const [capsOpen, setCapsOpen] = useState(false);
  /**
   * 这台机器上真的装了哪些 MCP / skill —— 抽屉里「还可以接入」只从这里挑。
   *
   * 以前池子是一张手写常量（ts-refactor / github / sentry…），点下去只是黑板上多一条
   * grant 记录，模型那边根本没有那个能力。现在装了什么才列什么：没装就一个都没有，
   * 先在 MCP 设置页 / skill 页装好，回来刷新这个面板就能看见。
   */
  const [installedCaps, setInstalledCaps] = useState<CollabCapDecl[]>([]);
  useEffect(() => {
    const cwd = typeof window === "undefined" ? "" : window.location.search;
    void (async () => {
      try {
        const res = await fetch("/api/collab/installed-caps" + cwd, { cache: "no-store" });
        const data = (await res.json().catch(() => ({}))) as {
          caps?: { id: string; kind: "mcp" | "skill"; label?: string }[];
        };
        setInstalledCaps(capsFromInstalled(data.caps ?? []));
      } catch {
        /* 读不到就当没装：宁可少显示，也不编一个装不了的东西让人去点。 */
        setInstalledCaps([]);
      }
    })();
    /* 只在挂载时读一次：装在别处改了配置，回来重挂面板即可（与 MCP 设置页同一节奏）。 */
  }, []);
  const [filter, setFilter] = useState<FilterId>(remembered.filter);
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);

  /* ---- 会话内交互状态：模型里没有落点，但设计稿有按钮 ---- */
  /**
   * 交付清单的勾选：**乐观界面状态**，但落地必须是一条黑板记录。
   *
   * 为什么不能只 setState：Gate 的 deliver 条件读的是黑板上的 artifact，
   * 只改本地 map 的话人勾了、Gate 还红着 —— 一个看起来像验收、实际什么都不影响的死按钮。
   * 为什么不能只写黑板：写盘 + 派发有往返，点一下要等一个 RTT 才出勾，手感像卡住。
   * 所以是 pending / ok / failed 三档：pending 用本地值立刻反馈，落地后由 view 覆盖，
   * failed 回滚并给一行提示。
   */
  const [taskDone, setTaskDone] = useState<Record<string, "pending" | "ok" | "failed">>({});
  const [archivedIds, setArchivedIds] = useState<Record<string, boolean>>({});
  /**
   * 召回次数与名额释放不再是本地计数器，和 gateReleased 同一条规矩：事实归黑板。
   *
   * 原来 setRecalls 自增、刷新归零，于是抽屉里「已召回 3 次 · 复用历史上下文」
   * 会在面板重启后凭空消失，右栏的「名额已释放」也一样。现在两者都由 view 折叠
   * `recall:<agentId>` / `release:<agentId>` 锚点得出，组件只负责把锚点写出去。
   */
  const releasedIds = view.released;
  const recalls = view.recalls;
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
  const [decomposeAnchor, setDecomposeAnchor] = useState<number | null>(remembered.decomposeAnchor);
  /** 本机记下的派发时刻：黑板窗口里翻不到锚点那条记录时用它兜底（见下面的 submittedAt）。 */
  const dispatchedAt = useRef<number | null>(null);
  /** 主 Agent 在流里的作者 id：判「这一轮说没说过话」用。 */
  const parentId = `session:${sessionId}`;
  /** 派发后 75s 板上仍无新记录 → 疑似卡住，给一个"停掉这一轮"的出口。 */
  const [stuck, setStuck] = useState(false);
  /** 上一帧的进度阶段：阶段条只许往前走（见 lib/collab/progress.ts 的 ORDER）。 */
  const [progressPhase, setProgressPhase] = useState<ProgressPhase | undefined>(
    remembered.progressPhase as ProgressPhase | undefined,
  );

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
  /** 在跑的席位：交给输入框上方的状态条。占位席位和终态的不进去。 */
  const parentTool = latestToolByAgent(view.stream)["session:" + sessionId] ?? null;
  /**
   * 计划步骤条（「第 3/6 步 · 正在接入进度条」）。
   *
   * 人问「为什么老卡住」时界面上只有最终回复和工具计数；模型每轮要十几次往返，中间那几分钟
   * 没有任何可核对的进度。计划本来就有（plan 工具每步状态），只是没摆到输入框上沿。
   * stalled 要求「没人跑 且 静默 ≥3 分钟」——正在认真干活不该被标成卡住。
   */
  const planStripData = planStrip(plan, {
    agentRunning,
    quietMs: parentTool ? Math.max(0, now - parentTool.at) : 0,
  });
  const activeAgents = pickActiveAgents(view.agents, now, {
    latest: latestToolByAgent(view.stream),
    streaming: Boolean(parentStreaming),
  });
  /** byId / avatarsById / boardView 每帧新建，等于把 memo 关掉。 */
  const { byId, avatarsById, boardView } = useMemo(() => {
    const byId: Record<string, CollabAgent> = {};
    const avatarsById: Record<string, CollabAvatar> = {};
    for (const agent of agents) {
      byId[agent.id] = agent;
      avatarsById[agent.id] = agent.avatar;
    }
    return { byId, avatarsById, boardView: { ...view, agents, byId } };
  }, [view, agents]);

  const tasks: CollabTask[] = view.tasks.map((task) => {
    const local = taskDone[task.id];
    /* ok 之后完全听服务端：那时黑板已有 artifact，view 才是最新事实。 */
    if (local === "pending" || local === "failed") return { ...task, done: local === "pending" };
    return task;
  });
  const capsOf = (agent: CollabAgent): CollabCap[] => {
    const recorded = view.caps[agent.id];
    /**
     * 板上记录 + 乐观态合并后必须去重：授权一次两边都写（黑板 grant 与组件的
     * extraCaps），照着拼会得到两条一模一样的「ui-ux-pro-max」，计数也变成 2/2。
     */
    if (recorded && recorded.length > 0) return dedupeCaps([...recorded, ...(extraCaps[agent.id] ?? [])]);
    /* 默认席位（以及接管了席位的同名真实 Agent）带固定能力声明。 */
    const ids = agent.capIds && agent.capIds.length > 0 ? agent.capIds : findSeat(agent.name) ? seatCapIds(agent.name) : null;
    if (ids) {
      return ids.flatMap((id) => {
        const decl = CAP_LABELS.find((item) => item.id === id);
        return decl ? [{ agentId: agent.id, kind: decl.kind, id: decl.id, label: decl.label, granted: true }] : [];
      });
    }
    return dedupeCaps([...defaultCaps(agent.seat, agent.id), ...(extraCaps[agent.id] ?? [])]);
  };
  const capsByAgent: Record<string, CollabCap[]> = {};
  for (const agent of agents) capsByAgent[agent.id] = capsOf(agent);

  /* esc 只剩一层：关详情抽屉。放大视图已经收进抽屉内部，不再另起弹层。 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (selectedId) setSelectedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId]);

  /**
   * 把「现场」写回记忆：这些 setter 是散在各处的，统一在这里订阅变化即可，
   * 不必改十几处调用点。只在值真的变了才写入（patchCollabUi 自己会去重）。
   */
  useEffect(() => {
    remember({
      selectedId,
      filter,
      decomposeAnchor,
      progressPhase,
    });
  }, [remember, selectedId, filter, decomposeAnchor, progressPhase]);

  /**
   * 还在等人的申请：黑板上的事实，映射成"这些节点该显示等人手"。
   * 主 Agent 写进来的申请作者归一成 session:<id>，与节点 id 对齐。
   */
  const awaitingIds = new Set(
    openPeopleRequests(board).map((request) =>
      request.authorId.startsWith("agent:") ? "session:" + request.authorId.slice("agent:".length) : request.authorId,
    ),
  );
  /**
   * 被配额拒过的申请：作者 id 归一到节点 id，角标从「等人手」换成「配额已满」。
   * 拒绝是 Host 写在黑板上的事实（refs: quota:denied），不是前端猜的。
   */
  const deniedByAuthor = new Map(
    [...quotaDenialsByAuthor(board)].map(([authorId, denial]) => [
      authorId.startsWith("agent:") ? "session:" + authorId.slice("agent:".length) : authorId,
      { reason: denial.reason, detail: denial.detail },
    ]),
  );
  const selected = selectedId ? byId[selectedId] ?? null : null;
  /** 本场用量总账：底栏与抽屉小计共用这一份，避免两处各算一遍。 */
  const usageSummary = aggregateUsage(view.stream, view.agents);
  /**
   * 显示层的活人计数：主 Agent 不进 children 的 counts（见 liveCounts）。
   * 顶栏「N 个 Agent · N 执行中」与「在跑/总数」都用这一份 —— 原来直接读
   * view.counts.working，主 Agent 在跑时顶上永远写 0；只补分子不补分母又会印成
   * 1/0。三处口径必须同源，否则两栏永远各说各话。
   */
  const runningNow = liveCounts(view);
  const children = agents.slice(1);
  const parent = agents[0]!;
  const projectName = cwd ? (cwd.split(/[\\/]/).filter(Boolean).pop() ?? "") : "";
  const stack = agents.slice(0, 6);
  const extra = agents.length - stack.length;
  /**
   * 刚发出、主 Agent 还没有任何可见活动的那一段。
   *
   * 事实来源是已有的 dispatchState（写板 → 唤醒 → 已派发），不再新增一个本地开关：
   * 多一个开关就多一处会和真相打架的地方。真实席位一旦有活动（activeAgents 非空）
   * 状态条就切到席位视图，这一段自动退场 —— 见 ActivityBar 的 pendingHandoff。
   */
  const handoff =
    activeAgents.length > 0
      ? null
      : dispatchState.state === "sent" && decomposeAnchor !== null
        ? {
            name: parent.name,
            note: "正在读黑板、拆解任务",
            waitedMs: Math.max(0, now - decomposeAnchor),
          }
        : null;

  /**
   * 派发进度：A（唤醒）→ B（拆解）→ C（谁接了）三段全部由现有数据派生。
   *
   * moved = 派发之后出现过的任何可见动作：板记录 / 主 Agent 的工具或思考。
   * everRan 用 wasRunning（这一轮到底起没起来）而不是 agentRunning（此刻在不在跑）——
   * 冷启动那 1–2 分钟 agentRunning 本来就是 false，拿它判「收工」正是上一版
   * 把整段进度在派发瞬间清空的原因。
   */
  const submittedAt =
    decomposeAnchor !== null
      ? /* 锚点那条记录可能不在黑板窗口里（翻页/重连），这时用派发时本机记下的时刻兜底。
           绝不许回落到 now：now 每秒都在涨，「派发之后」这个判据就永远不成立。 */
        (board.find((entry) => entry.seq === decomposeAnchor)?.at ?? dispatchedAt.current ?? now)
      : now;
  const movedAfterAnchor =
    decomposeAnchor !== null &&
    (board.some((entry) => entry.seq > decomposeAnchor) ||
      view.stream.some(
        (item) => (item.kind === "tool" || item.thought !== undefined) && item.at > submittedAt,
      ));
  /**
   * 派发之后主 Agent 到底有没有说过话。
   *
   * 只认「谁 + 什么时候」：板上锚点之后有记录，或流里出现主 Agent 派发之后的任意一条
   * （工具、思考、正文都算）。以前只认工具条目，于是「答完就收工、一个字都不额外落板」的轮次
   * 拿不到任何收口信号，提示条/占位/阶段条只能一直挂着。
   */
  const parentActedAfterAnchor =
    decomposeAnchor !== null &&
    (board.some((entry) => entry.seq > decomposeAnchor) ||
      view.stream.some(
        (item) => item.authorId === parentId && item.at > submittedAt && item.streaming !== true,
      ));
  /**
   * 这一轮收口了吗 —— 提示条 / 拆解占位 / 阶段条 / 75s 看门狗共用这一个判据。
   *
   * 关键是**不再依赖 wasRunning**：wasRunning 只在面板亲眼看见 agentRunning 变 true 时才立起来，
   * 面板后挂、冷启动、或那一轮短到没被轮询撞上，它就一直是 false，锚点于是永远清不掉，
   * 人看到的就是「对话早完了，左下角还在念『已派发 · 主 Agent 开始处理』」。
   * 现在改成：主 Agent 派发之后有过动作，且此刻不在跑 —— 就是收工。
   */
  const roundSettled = decomposeAnchor !== null && !agentRunning && parentActedAfterAnchor;
  const progress = deriveProgress(
    {
      dispatch: dispatchState.state,
      anchor: decomposeAnchor,
      agentRunning,
      everRan: wasRunning.current || roundSettled,
      taskCount: view.tasks.length,
      taskDone: view.tasks.filter((task) => task.done).length,
      activeSeats: activeAgents.length,
      claimedSeats: agents.filter(
        (agent) =>
          agent.seat !== "parent" &&
          !agent.placeholder &&
          (agent.status === "working" || agent.status === "thinking") &&
          agent.task.trim().length > 0,
      ).length,
      moved: movedAfterAnchor,
      waitedMs: decomposeAnchor !== null ? Math.max(0, now - submittedAt) : 0,
    },
    progressPhase,
  );
  useEffect(() => {
    setProgressPhase(progress.phase);
  }, [progress.phase]);

  /**
   * 派发提示条：只在这件事**还需要人知道**的时候出现。
   *
   * 原来只要 state==="sent" 就常驻印「已派发 · 主 Agent 开始处理」，于是一轮跑完、
   * 人都已经看到回答了，左下角还在念同一句 —— 看上去像「还在派、还没开始」，
   * 也就是「对话完毕了但提示还在」。事实是它早就处理完了。
   *
   * 现在按生命周期收口：锚点被清（板上出现了这一轮的结果 / 主 Agent 收工）就不再显示。
   */
  const notice =
    stuck
      ? "派发后 75s 板上没有新记录，这一轮可能卡住了"
      : dispatchState.state === "sending"
      ? agentRunning
        ? "已写入黑板，正在唤醒主 Agent…"
        : "会话未运行，正在冷启动（首次约 1–2 分钟）…"
      : dispatchState.state === "sent"
        ? decomposeAnchor === null
          ? null
          : dispatchState.mode === "follow_up"
            ? "主 Agent 正在跑 · 这条已排队" +
              (dispatchState.queued ? "（第 " + dispatchState.queued + " 条）" : "") +
              "，本轮结束自动开跑"
            : "已派发 · 主 Agent 开始处理"
        : dispatchState.state === "error"
          ? humanizeDispatchError(dispatchState.message ?? "派发失败").text
          : null;

  /** 原始报错（折叠在提示的 title 里）：人要看得出是哪一种失败，但不该占版面。 */
  const noticeRaw =
    dispatchState.state === "error" ? humanizeDispatchError(dispatchState.message ?? "").raw : null;

  /**
   * 解除阻塞写的是指令（task），不是提问（question）。
   *
   * 用 question 会自锁：gate 的 quiet 条件数「未决提问」，这条指令本身就是一条
   * question，于是按一次 gate 就多一条未决，永远打不开。
   */
  /**
   * 「解除阻塞」按不下去时给一句说明。
   *
   * 只有 idle 落到这里：那一条没有可发的动作（发指令只会让 idle 更红，见 gate-fix.ts），
   * 所以不写板、不唤醒，只在卡片上把原因说出来。
   */
  const [gateWait, setGateWait] = useState<string | null>(null);

  const gateFix = () => {
    setGateWait(null);
    /*
     * 发哪种指令由 gate 上**第一个**未通过条件决定，规则本体在 lib/collab/gate-fix.ts
     * （卡 quiet 就回答那条提问、卡 reviewed 就叫别的席位复核、其余照原样催一次），
     * 组件这边只挑文案。分流搬出去是因为它错过一次：三种情况发过同一句催办。
     */
    /**
     * 没通过校验的席位要一起传：只发一句「请补齐」时，人不知道是谁、差什么，
     * 于是同一句催办被反复发进板子。reason 由 Host 写在 verification 里（见
     * agent-host/subagent-verification.ts）。
     */
    const draft = gateFixDraft({
      ...view,
      unverifiedSeats: view.agents
        .filter((agent) => agent.unverified)
        .map((agent) => ({ name: agent.name, reason: agent.verificationReason?.trim() || "缺校验证据" })),
    });
    if (draft.kind === "answer-question") {
      /* 拿不到提问原文时不拼那个空格，免得发出一条只有前缀的空话。 */
      send(t("collab.gate.fixPrefix") + (draft.detail ? " " + draft.detail : ""), "note");
      return;
    }
    if (draft.kind === "ask-verify") {
      /* 点名席位与原因：这是唯一能让 verify 变绿的动作 —— 让那个席位自己重跑一次。 */
      send(
        t("collab.gate.verifyAsk") + " " + draft.detail + "（" + t("collab.gate.verify") + "）",
        "note",
      );
      return;
    }
    if (draft.kind === "ask-review") {
      /* 复核缺位：把还在等复核的交付列出来，让另一个席位去看，而不是催作者再跑一遍。 */
      send(
        t("collab.gate.fixPrefix") + " " + t("collab.gate.reviewed") + (draft.value ? " " + draft.value : ""),
        "note",
      );
      return;
    }
    /* 同一组阻塞项只派发一次：连点「解除阻塞」不该把同一条指令刷进黑板、
       也不该反复唤醒 Agent（上一版就是这么刷出 #5/#6/#7 的）。 */
    if (draft.kind === "wait") {
      setGateWait(t("collab.gate.waitIdle"));
      return;
    }
    if (lastGateFix === draft.key) return;
    setLastGateFix(draft.key);
    const items = draft.ids.map((id) => t("collab.gate." + id as never)).join(" · ");
    /**
     * 发 note 而不是 task：这是机器生成的催办，不是人派的活。
     * 以前写 task 时，面板会把它当成一条带活的任务记录，子 Agent 读到"gate 还阻塞在
     * 这些条件上"就照着去干活，派活兜底也跟着拉了一批 Coder（见黑板 #42~#48）。
     */
    send(t("collab.gate.fixPrefix") + " " + items, "note");
  };
  /**
   * Gate 放行：往黑板写一条 post，**同时**记下这一次放行。
   *
   * 之前只写了 post 就完事，界面无从知道"人按过放行"，于是 Gate 卡片的文案
   * 只能写死成"已放行 10% 灰度"—— 刚打开面板、一份交付物都没有的时候也这么说，
   * 与下面那行 "0 追踪" 自相矛盾。
   *
   * 现在这条事实来自黑板（gate:released 锚点 + view 折叠），不再是一个 useState：
   * 本地 state 刷新就丢，而「这批交付已经放行过」是必须活过刷新的团队事实。
   */
  const gateRelease = () => {
    void post(t("collab.gate.releasePost"), "artifact", [GATE_RELEASED_REF]).catch((cause: unknown) => {
      setPostError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  /**
   * 招募席位走 fleet（herdr.spawn），不是一次性 subagent。
   * 席位是常驻角色：fleet agent 能被 message 续问、保留上下文，改动直接落在
   * 当前工作区；subagent 跑完即回收，人对它说"接着改"就没法接了。
   */
  const spawnRecruit = async (target: { name: string; task: string }) => {
    if (!cwd) throw new Error("no cwd");
    /**
     * 点了名的预设席位 → 直接派给那个常驻席位，而不是新开一张 agent-N。
     *
     * 为什么收在这里：面板块里"派活"的收口就是这里 —— 招募条的待批准卡（ask 档）与
     * 自动派生（auto 档）最终都调 spawnRecruit。放在这一层，两条分支走的是同一份判定，
     * 不需要在卡片上再挂一个 state，也不必让 RecruitBar 认得席位表。
     *
     * 写成一行 assign:<seat> 就交给既有的 pendingSeatSpawns（下面那个 effect）拉起：
     * 席位是常驻的，人写「@Coder 修一下」的意图就是"交给 Coder"，不该先批准再等它拉起；
     * 一次临时派生还会占掉一个招募名额。没点名的（agent-1 那句通用任务）照旧原样派生。
     */
    const targetSeat = seatTargetOf(target.task);
    if (targetSeat) {
      /* 正文换成抹掉 mention 之后的那句活：任务书里不必再带一遍 `@Coder`。 */
      record(targetSeat.task, "task", ["assign:" + targetSeat.seatId]);
      return;
    }
    const response = await fetch("/api/herdr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "spawn", name: target.name, task: target.task, cwd }),
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
  };

  /** 人写的记录：写板 + 唤醒主 Agent（机器记录不派发）。 */
  /**
   * `mentions` = 人在输入框里用 `@` 选中的人（带 id）。
   *
   * 它们以 ref 写进黑板：这样"这条是给谁的"是板上的一条事实，而不是下游从正文里
   * 正则解析 `@名字` 猜出来的——名字会重名、会改名，猜错时人看不出任何异常。
   * 正文里仍保留 `@名字` 供人阅读。
   *
   * id 的语义在 mentionRefs 里收口：人选中是 **agent**（id 可能是 uuid、名字才是
   * "UI"），而下游解析器只认 **席位**。以前两条路径都直接写 `assign:<id>`，于是
   * `assign:<uuid>` 谁都匹配不上，派活静默落空。
   */
  const send = (
    text: string,
    kind: BoardKind,
    attachments?: readonly BoardAttachment[],
    mentions?: readonly { id: string; name: string }[],
    /** 派活策略：成对给才发（半声明会被 Host 拒，且人看不出原因）。 */
    policy?: { deliveryMode?: TaskDeliveryMode; mergeAuthority?: MergeAuthority },
  ) => {
    /* 人回答一条带 key 的提问 = 点名关闭它。模型写的 answer 不走这条路，所以它不会被
       顺手关掉一个带 key 的决策（那等于假通过），只有人的回答算权威。 */
    const baseRefs = (mentions ? mentionRefs(mentions) : null) ?? [];
    const refs = [...baseRefs, ...(kind === "answer" ? decisionAnswerRefs(board) : [])];
    setPosting(true);
    setPostError(null);
    void (async () => {
      /* 拆解轮次压到 off；本轮结束由 agentRunning 回落恢复原档位。 */
      if (previousThinking.current === null) previousThinking.current = await readThinkingLevel(sessionId);
      if (previousThinking.current && previousThinking.current !== "off") {
        await setThinkingLevel(sessionId, "off");
        loweredThinking.current = true;
      }
      /* cwd 传下去：派发时要把图片附件读成图片内容，模型才看得见图。 */
      /*
       * 人按下发送 = 放行动手。
       *
       * 以前不传 intent，派发侧只能靠词表猜 —— 「完成剩余待办」「修复」「优化」全都不在词表里，
       * 于是每一轮都被判成「只答一句」，面板里连着几轮只有散文、一个席位都没动。
       * 发送本身就是最强的 act 信号：人写完按了回车，不是来问一句的。
       */
      return post(text, kind, refs.length > 0 ? refs : undefined, {
        dispatch: true,
        attachments,
        cwd,
        intent: "act",
        ...(policy ?? {}),
      });
    })()
      /**
       * 拿不到 seq 就**别动**锚点，绝不要写 null。
       *
       * post 可能返回一条去重命中的旧记录（连点时），也可能没带 entry：把它写成 null
       * 等于把刚点下的这一次派发当成「从没派过」—— 状态条、拆解占位、75s 看门狗全在同一帧里
       * 消失，人看到的就是「发出去以后什么都没有」。只在真的拿到 seq 时才换锚点。
       */
      .then((result) => {
        const seq = result.entry?.seq;
        if (typeof seq === "number") {
          dispatchedAt.current = Date.now();
          setDecomposeAnchor(seq);
        }
      })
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
          /**
           * 文件类反问（Host 问「要我改哪个文件？」）的选项来自提问上的 candidate: refs，
           * 不是从正文抠：label 会被截到 90 字、反引号被洗掉，长路径就点不对了。
           */
          const parsed = choicesForQuestion(askEntry);
          if (parsed.length > 0) return parsed;
          return [
            { id: "go", label: t("collab.decision.goAhead") },
            { id: "hold", label: t("collab.decision.holdOn") },
          ];
        })(),
      }
    : null;
  /**
   * 选了就走答复路径：写回黑板 + 唤醒主 Agent，和人在输入框里打一句是同一件事。
   *
   * 文件类选项发**原样路径**，不发按钮上的 label：Host 那边（resolveScopePick）按路径认人，
   * 而 label 只保证好看（截断、去反引号），路径必须一字不差，否则改到别的文件上。
   */
  const decideQuestion = (choice: DecisionChoice) => {
    send(choice.file ?? choice.label, "answer");
  };

  /** 机器记录：只写黑板，不唤醒 Agent。 */
  const record = (text: string, kind: BoardKind, refs?: string[]) => {
    void post(text, kind, refs).catch((cause: unknown) => {
      setPostError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  /**
   * 控制面：打断 / 重开。
   *
   * 重开**不是**发一条文本让 worker「重启自己」—— Host 对这类数据面文本返回 ok:false，
   * 会话里只会多一句没人执行的话。这里走会话重建：先停掉旧会话，按同一个名字新开一个，
   * 新会话的第一句话是「先读黑板最新派活」—— 上下文由黑板恢复，不靠旧会话的记忆。
   */
  /**
   * 停掉一位 Agent：分流到它自己的停止通道，失败必须留痕。
   *
   * 原先这里统一 abortSession(agentId)，把 herdr/subagent 的 id 打给会话接口：
   * 只会 404，面板上留一行「控制失败」，agent 照旧在跑 —— 而它收工后主 Agent
   * 还会被自动唤醒，于是「打断完又派活」。
   */
  const stopAgent = async (agentId: string): Promise<boolean> => {
    const agent = view.byId[agentId];
    if (!agent) {
      record("控制失败：板上没有 " + agentId, "note");
      return false;
    }
    const ok = await stopCollabAgent(agent, sessionId).catch(() => false);
    if (!ok) {
      record("控制失败：停 " + agent.name + " 失败（Host 说它已不在运行，或 id 不被认）", "note");
      return false;
    }
    record("停止 " + agent.name, "note");
    return true;
  };

  const controlSeat = async (agentId: string, action: "interrupt" | "restart") => {
    try {
    const reason = readOnlyReason(health);
    if (reason) throw new Error(reason);
    const agent = view.byId[agentId];
    const name = agent?.name ?? agentId;
    if (action === "interrupt") {
      const ok = await stopCollabAgent(agent ?? { id: agentId }, sessionId).catch(() => false);
      if (!ok) throw new Error("停 " + name + " 失败：Host 说它已不在运行，或 id 不被认");
      record("打断 " + name, "note");
      return;
    }
    /**
     * 重开：先真的停掉旧的，再起同名的新会话。
     * 原先这里同样用 abortSession(agentId)（打不中），紧接着又 spawn 一个同名 agent ——
     * 两个进程在同一 checkout 上抢文件。已归档的不需要停；停不掉就放弃重开，宁可不做也不双跑。
     */
    const stopped = await stopCollabAgent(agent ?? { id: agentId }, sessionId).catch(() => false);
    if (!stopped && agent?.state !== "archived") {
      throw new Error("旧会话没停掉，放弃重开（避免同名双跑）");
    }
    if (!cwd) throw new Error("重开需要工作区路径（cwd 还没就绪）");
    const response = await fetch("/api/herdr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "spawn",
        name,
        task: "接续上一轮：「" + name + "」的会话被重开，先读黑板最新派活与 worker 状态行再继续。",
        cwd,
      }),
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
    record("重开 " + name, "note");
    } catch (cause) {
      /* 控制失败必须留痕：点了不吭声，人只会再点一次，而每一次重开都是一个新进程。 */
      record("控制失败：" + (cause instanceof Error ? cause.message : String(cause)), "note");
    }
  };

  /**
   * 勾选交付：本地先落 pending（立刻出勾），同时往黑板写 artifact。
   *
   * 只对**未完成**的项写入：取消勾选在「交付物已存在」的语义下没有对应记录，
   * 硬造一条 revoke 会让 deliver 条件变得可以人为抹掉 —— 那不是验收，是擦黑板。
   */
  const toggleTask = (task: CollabTask) => {
    if (task.done) return;
    setTaskDone((previous) => ({ ...previous, [task.id]: "pending" }));
    void post(t("collab.task.accept") + " " + task.label, "artifact", ["task:" + task.id])
      .then(() => setTaskDone((previous) => ({ ...previous, [task.id]: "ok" })))
      .catch(() => {
        /* 回滚：黑板没写成，勾不能留着，否则人以为已经验收了。 */
        setTaskDone((previous) => ({ ...previous, [task.id]: "failed" }));
      });
  };

  const archiveAgent = (agent: CollabAgent) => {
    setArchivedIds((previous) => ({ ...previous, [agent.id]: true }));
    record("归队 " + agent.name, "note");
  };
  const recallAgent = (agent: CollabAgent) => {
    setArchivedIds((previous) => ({ ...previous, [agent.id]: false }));
    /* 锚点跟着这条记录走：一次召回一条，次数就是 view.recalls 折叠出的条数。 */
    record("重新召回 " + agent.name, "note", [recallRef(agent.id)]);
  };
  const releaseAgent = (agent: CollabAgent) => {
    record("释放名额 " + agent.name, "note", [releaseRef(agent.id)]);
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
  useEffect(() => {
    if (decomposeAnchor === null) return;
    if (dispatchState.state === "error") {
      setDecomposeAnchor(null);
      return;
    }
    /**
     * 主 Agent 不再在跑 = 这一轮已经收工或被人停掉。
     *
     * 以前只认「板上出现新记录」和「主 Agent 跑了工具」，于是被中途停掉、
     * 或跑完没落板的轮次会让「正在拆解…」永久挂在右栏，和左栏的 Idle 对着干。
     * Host 推送的 agentRunning 是唯一真相：它落下去就撤占位。
     *
     * 但「落下去」有两种，必须分开：
     *  - 还没起来（派发后 Host 冷启动 / 唤醒要 1–2 分钟，agentRunning 本来就是 false）
     *  - 已经收工（跑过之后回落）
     * 只看 !agentRunning 会把第一种也当成收工，于是锚点在派发那一刻就被清掉 ——
     * 状态条的「已交给 X · 正在读黑板、拆解任务」、右栏的拆解占位、75s 卡住检测
     * 全都在同一帧里消失，人看到的就是「发出去以后什么都没有」。
     * wasRunning 由下面那个恢复思考档位的 effect 维护：它记的是「这一轮到底起没起来」。
     */
    if (!agentRunning) {
      if (!wasRunning.current) return;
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
  }, [board, decomposeAnchor, dispatchState.state, view.stream, parentId, agentRunning]);

  /**
   * 席位拉起：判据全部交给 lib/collab/seat-spawn.ts（那一层从黑板派生幂等账）。
   *
   * 这里只剩两件事 —— 同一席位的一次派活在**本挂载内**不重复拉起（spawnInFlight），
   * 失败时把话写成人能读的一句。以前整套判据都在 useRef 里：组件一重挂载（切会话、
   * 两栏各挂一份、刷新视图）ref 就清空，板上每一条历史 assign 会被重新拉起一遍，
   * 舰队占满 8 个槽位时就是同一句「Fleet is full」连刷四五条。
   */
  const spawnInFlight = useRef<Set<string>>(new Set());
  /** 写 miss 记录也是异步的：板子还没刷新时重跑 effect 会重复写，所以同样在内存里挡一手。 */
  const missInFlight = useRef<Set<string>>(new Set());
  /**
   * 点名了、却认不出席位：这条必须留在板上。
   *
   * 以前这里就是一句 `continue` —— 人 @ 了一个 id（refs 写成 `assign:<uuid>`），
   * 下游谁都认不出，既不 spawn 也不报错，板上干净得像派成功了；主 Agent 只看得到
   * 「没人接」，转手自己上手干完。落不到地的派活和失败一样需要人看见。
   */
  useEffect(() => {
    for (const miss of pendingSeatMisses(board)) {
      const key = miss.seatRef + "#" + miss.seq;
      if (missInFlight.current.has(key)) continue;
      missInFlight.current.add(key);
      record(seatMissText(miss.seatRef, miss.seq), "note", [DISPATCH_MISS_REF]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- record 每次渲染都是新函数（同下）
  }, [board, seats]);
  useEffect(() => {
    for (const spawn of pendingSeatSpawns(board)) {
      /* pendingSeatSpawns 只吐 findSeat 认得出来的席位，这里认不出属于实现漂移，不再派。 */
      /* 工卡优先：任务书里印的能力必须和 Host 真正授权的同源（见 agent-host/seat-registry.ts）。 */
      const seat = seats.find((item) => item.id === spawn.seatId) ?? findSeat(spawn.seatId);
      if (!seat) continue;
      const key = spawn.seatId + "#" + spawn.seq;
      if (spawnInFlight.current.has(key)) continue;
      const taken = agents.some(
        (agent) => !agent.placeholder && agent.name.toLowerCase() === seat.name.toLowerCase(),
      );
      /* 同名 Agent 已在场 = 正常接替，不是失败：这条交给它接着做，板上不必留噪声。 */
      if (taken) continue;
      spawnInFlight.current.add(key);
      void spawnRecruit({ name: seat.name, task: seatBriefing(seat, spawn.text) }).catch(
        (cause: unknown) => {
          /**
           * 失败必须留痕（不写就变成「发出去以后什么都没发生」），但一次派活只写一条：
           * 幂等键是「席位 + 派活 seq」，重挂载不会再写第二条，刷屏就没了。
           */
          const raw = cause instanceof Error ? cause.message : String(cause);
          record(seatFailText(seat.name, humanizeDispatchError(raw).text), "note", [DISPATCH_FAILED_REF]);
        },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- record 每次渲染都是新函数，列进来会让 effect 每帧重跑；重复派活已由 spawnInFlight + 板上的失败记录挡住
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
          {loopEnabled && <LoopIterationBar cwd={cwd} />}
          {/* 模式（工具集）开关收进「能力」面板底栏：它换的是工具集而不是视图，
              常驻在工具栏上时和标签栏那对「单 Agent / 协作」长得一模一样，读起来就是重复。
              唯一的例外是跟随失败 —— 没切成必须当场说出来：面板开着时由面板里的
              提示行说，关着时由这一枚琥珀色 chip 说，两处不同时出现。 */}
          {!capsOpen && laneFollowNotice ? (
            <span
              role="status"
              title={laneFollowNotice}
              className="max-w-[260px] shrink-0 truncate rounded-[6px] border border-[#F3D9A4] bg-[#FFFBF0] px-1.5 py-0.5 text-[10px] leading-4 text-[#92400E]"
            >
              {laneFollowNotice}
            </span>
          ) : null}
          <span className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCapsOpen((value) => !value)}
              aria-pressed={capsOpen}
              className={
                "h-5 rounded-[6px] border px-1.5 text-[11px] leading-none transition-colors " +
                (capsOpen
                  ? "border-[#C7CBF5] bg-[#F7F8FE] text-[#4F46E5]"
                  : "border-[#E1E6EE] text-[#4B5563] hover:bg-[#F2F3F6]")
              }
            >
              {t("collab.caps.button")}
            </button>
            {/* 这里原来还有一个「切回单 Agent」：和标签栏右端那对开关、和左边泳道组的
                「单 Agent」三处说同一件事，最常用的入口反而不显眼。视图切回只留标签栏
                一处；泳道组留在这里是因为它换的是工具集，不是视图。onExit 仍给
                「派发失败 → 去单 Agent 唤醒」那条兜底用，那边没有别的出口。 */}
          </span>
          {/* 设计稿最右边这一簇（run-count 的 margin-left:auto 把它们推到末尾）：
              席位计数 → 面板块 → 在场 agent 头像堆叠。中间不留断口，
              否则两处 auto 会把空白劈成两半，整簇悬在栏中间。
              原来这里是 .run-state（绿点 + running/paused 文案），它和输入框上方
              的 .activity-bar 说的是同一件事，顶栏留一句重复的话没有信息量；
              换成「正在跑 / 总席位」的紧凑数字，跑道上有谁仍由 activity-bar 负责。 */}
          <span className="run-count" title={t("collab.status.working")}>
            <i aria-hidden="true" data-live={runningNow.working > 0 ? "true" : "false"} />
            {runningNow.working}/{runningNow.total}
          </span>
          {/* 工作区健康从「压在顶栏下的一条红横幅」收成这一枚药丸：
              只读/缺源是常态（另一个实例开着就会这样），不该占掉一行、也不该用红色
              去和真正的错误抢注意力。点开是一张说明卡，写清是什么、被挡的是哪两个动作。 */}
          <ReadOnlyBanner health={health} now={now} />
          <span className="demo-badge">{t("collab.workspace")}</span>
          {/* 驻场：一枚 22px 药丸，和同排的席位计数/只读药丸/工作台徽标同一度量 —— 它属于这条栏。
              点开的内容落在 chip 右缘下方的浮层里（.sa-pop，绝对定位、脱流）：它不进 .app 的网格，
              所以展开时主舞台的 1fr 一分不变（早先它独占一行 auto，一开就挤压画面）。 */}
          {superagentCard ? (
            <span className="sa-anchor" ref={superagentAnchorRef}>
              <SuperagentChip
                card={superagentCard}
                open={superagentOpen}
                controls={superagentPanelId}
                onToggle={() => setSuperagentOpen((open) => !open)}
              />
              {superagentOpen ? (
                <div
                  className="sa-pop"
                  id={superagentPanelId}
                  role="dialog"
                  aria-label="驻场"
                  tabIndex={-1}
                >
                  {superagentCard && "enabled" in superagentCard ? (
                    <SuperagentDisabledHelp />
                  ) : (
                    <SuperagentCardHost
                      onCollapse={() => setSuperagentOpen(false)}
                      card={superagentCard}
                      onAction={(id) => {
                        if (id === "openState") return;
                        const paused = id === "pause";
                        void setSuperagentPaused(paused, sessionId)
                          .then(() => fetchSuperagentCard({ mode: "observe", sessionId }))
                          .then(setSuperagentCard)
                          .catch(() => setSuperagentCard(undefined));
                      }}
                      onOpen={(row) => {
                        // 行的目标由 Host 给（ticket / thread / decision / effect）：这里只做选择，不猜语义。
                        if (row.action) setSelectedId(row.action.ref);
                      }}
                    />
                  )}
                </div>
              ) : null}
            </span>
          ) : null}
          <span className="stack" aria-label={t("collab.onStage")}>
            {stack.map((agent) => (
              <span key={agent.id} className="stack-av" data-status={agent.status}>
                <AgentAvatar id={agent.id} avatar={agent.avatar} status={agent.status} size={20} />
              </span>
            ))}
            {extra > 0 && <span className="stack-more">+{extra}</span>}
          </span>
        </header>

        <div className="split">
          <TaskThread
            cwd={cwd}
            /* 只读时把「派活」置灰并给出原因：后端本来就拒，缺的是这句解释。 */
            readOnly={Boolean(health?.readOnly)}
            readOnlyReason={readOnlyReason(health, now)}
            closedDecisionKeys={closedDecisionKeys}
            sessionId={sessionId}
            memoryKey={memoryKey}
            groups={view.groups}
            streaming={parentStreaming}
            streamingAction={parentTool?.text ?? null}
            plan={planStripData}
            triage={view.triage}
            filter={filter}
            onFilterChange={setFilter}
            onPost={send}
            /* `@` 候选来源：Task Flow 里的真实 agent，含已归档（人要找人接着改）。 */
            agents={view.agents}
            /* 在跑的人头像外圈呼吸：左栏（TaskThread 里的流）据此加 data-status。 */
            statusOf={(agentId) => view.byId[agentId]?.status ?? "idle"}
            onWarm={warm}
            posting={posting}
            postError={postError}
            error={error}
            title={parent.name}
            summary={t("collab.summary", {
              agents: runningNow.total,
              running: runningNow.working,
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
            handoff={handoff}
            progress={dispatchState.state === "idle" ? null : progress}
            tasks={view.tasks}
            queued={dispatchState.queued ?? 0}
            /* 停的是「还在跑的那一位」：先按席位找对接口，失败了要留在板上。 */
            onStopAgent={(agentId) => {
              void stopAgent(agentId).then((ok) => {
                if (ok) setStuck(false);
              });
            }}
            onPick={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
            notice={notice}
            /* 派发中 = 琥珀呼吸点；失败/卡住 = 红点。别让「在跑」和「挂了」长一样。 */
            noticeTone={
              dispatchState.state === "error" || stuck
                ? "error"
                : dispatchState.state === "sending" || (dispatchState.state === "sent" && decomposeAnchor !== null)
                  ? "busy"
                  : "info"
            }
            noticeRaw={noticeRaw}
            {...(dispatchState.state === "error" && onExit
              ? { noticeAction: { label: "去单 Agent 唤醒", onClick: onExit } }
              : stuck
                ? {
                    noticeAction: {
                      label: "停掉这一轮",
                      onClick: () => {
                        void abortSession(sessionId).then((ok) => {
                          if (!ok) {
                            record("控制失败：这个会话没在跑，这一轮停不下来", "note");
                            return;
                          }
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
            /* 右栏的待办落点：同一张未决提问，左右两边都能批。 */
            ask={
              askEntry && decision
                ? {
                    agentId: askEntry.author.role === "parent" ? parentId : askEntry.author.id,
                    choices: decision.choices,
                  }
                : null
            }
            onDecide={decideQuestion}
            awaiting={awaitingIds}
            denied={deniedByAuthor}
            selectedId={selectedId}
            onSelect={(agentId) => setSelectedId((current) => (current === agentId ? null : agentId))}
            onGateFix={gateFix}
            gateWaitNote={gateWait}
            onGateRelease={gateRelease}
            gateReleased={view.gateReleased}
            crew={crewOf(health)}
            readOnly={Boolean(health?.readOnly)}
            readOnlyReason={readOnlyReason(health, now)}
            onControlSeat={controlSeat}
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
                    usage={usageSummary.bySeat[selected.id] ?? null}
                    now={now}
                    gate={view.gate}
                    tasks={tasks}
                    evidenceByTask={view.evidenceByTask}
                    caps={capsByAgent[selected.id] ?? []}
                    pool={capPoolFor(capsByAgent[selected.id] ?? [], installedCaps)}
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

        {/* 这里原本还有一条整宽页脚（快捷键提示 + tracks 计数）：和右栏 CollabBoard 的
            .board-foot 是同一句话的第二次渲染 —— 「↑↓ 节点 · N 招募 · A/R 批准拒绝 · Esc 关闭」
            与「N tracks」两处都在讲，空板面上就成了输入框底下那行没来由的浮字。
            保留板尾那一份（它贴着节点列表，键位提示才有指代），整宽这条删掉。 */}

        {/* 本场总账：谁花的、哪一轮花的，点一行开对应席位。 */}
        <CollabUsageStrip
          summary={usageSummary}
          agents={view.agents}
          meters={sessionMeters.meters}
          upstream={upstreamUsage.currentUsage}
          onOpenSeat={(agentId) => setSelectedId(agentId)}
        />

        {capsOpen && (
          <CapabilityPanel
            cwd={cwd}
            health={health}
            onToggleGuard={setGuard}
            onClose={() => setCapsOpen(false)}
            /* 模式放在这里：面板回答「这个项目能做什么」，工具集正是同一类问题。 */
            footerSlot={
              <LaneSwitch
                sessionId={sessionId}
                initialMode={laneModeOf(board)}
                labels={{ collab: t("collab.lane.collab"), solo: t("collab.lane.solo") }}
                label={t("collab.lane.label")}
                hint={t("collab.lane.hint")}
                notice={laneFollowNotice}
                onManualSwitch={(next) => remember({ lane: next })}
              />
            }
          />
        )}


      </div>
    </div>
  );
}
