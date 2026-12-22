"use client";

/**
 * 协作工作台的数据层。
 *
 * 三份真源，各自用最便宜的方式拿：
 *   - 子 Agent / 舰队 Agent：共享 SSE 快照（lib/collab/live-store，引用计数 + 本地缓存），
 *     切栏/重挂载不会重连，也不会白屏等握手；
 *   - 黑板：模块级页缓存先出画面，再按 head 游标增量拉；
 *   - 1 秒"现在"：只在真有运行中的 Agent 时才跳，窗口隐藏时不叫醒渲染进程。
 *
 * 打开面板的成本压到：一次同步读缓存 + 一次异步小请求。预热与探活都挪到首帧空闲之后。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BoardAttachment, BoardEntry, BoardKind } from "@contract/domains/board";
import { boardImagesForModel } from "@/lib/collab/attachment";
import { buildView } from "@/lib/collab/model";
import { planFromActivity } from "@/lib/collab/plan-activity";
import type { PlanProgress } from "@/lib/plan-progress";
import { TEAM_SEATS, type TeamSeat } from "@/lib/collab/team";
import { readBoardCache, writeBoardCache } from "@/lib/collab/board-cache";
import { ACTIVITY_STALE_MS, activityRunningOf, needsClock } from "@/lib/collab/clock";
import {
  EMPTY_FLEET,
  EMPTY_SUBAGENTS,
  agentsFeed,
  boardFeed,
  fleetFeed,
  subagentsFeed,
} from "@/lib/collab/live-store";
import {
  dispatchBoardEntry,
  probeFollowUpDepth,
  resolveIntent,
  warmSession,
  type DispatchMode,
} from "@/lib/collab/dispatch";
import type { DispatchIntent } from "@/lib/collab/dispatch-hints";
import type { MergeAuthority, TaskDeliveryMode } from "@/lib/collab/task-brief";
import {
  sessionTitleSnapshot,
  sessionTitlesVersion,
  subscribeSessionTitles,
} from "@/lib/session-titles";

/** 黑板是只追加日志；面板只留最近 400 条，再往前的靠翻页找回来。 */
/**
 * 派发成功后本地乐观「在跑」的有效期。
 *
 * 短：只覆盖「写板 → Host 起 turn → 第一帧 activity 回来」这段；太长会让误判
 * 拖得更久，太短则「1 个在跑」闪一下就没。
 */
const OPTIMISTIC_RUNNING_MS = 15_000;

const MAX_BOARD = 400;
/** 暂停实时时的空订阅：hooks 不能条件调用，用稳定的空实现代替。 */
const NO_SUBSCRIBE = () => () => {};

export interface DispatchState {
  state: "idle" | "sending" | "sent" | "error";
  mode?: DispatchMode;
  /** follow_up 排队时排在第几位（0/缺省 = 读不到，只说"已排队"）。 */
  queued?: number;
  message?: string;
  /**
   * 这一轮被判成「动手」还是「只答」，以及依据。
   *
   * 以前判错是完全静默的：人只知道 agent 没干活，看不到是谁判的、按哪条判的。
   * 有了它，面板能把「判成只答」显出来，也能一眼认出「词表又漏了一个词」。
   */
  intent?: DispatchIntent;
  intentSource?: "explicit" | "heuristic";
}

/**
 * 空位席位的 S/M 徽标照工卡显示。
 *
 * agent.capIds 一直是个没人写的字段（CollabSurface 优先读它、读不到才回退源码常量），
 * 于是人改过 seat-config 以后，面板还印着出厂能力 —— 最像 bug 的那种"改了没反应"。
 *
 * 只填空位卡：真实子 Agent 的 caps 来自黑板事实（grant 记录），不能被工卡盖掉。
 */
function withSeatCaps(
  view: ReturnType<typeof buildView>,
  seats: readonly TeamSeat[],
): ReturnType<typeof buildView> {
  const byName = new Map(seats.map((seat) => [seat.name.toLowerCase(), seat]));
  let touched = false;
  const agents = view.agents.map((agent) => {
    if (!agent.placeholder) return agent;
    const seat = byName.get(agent.name.toLowerCase());
    if (!seat) return agent;
    const capIds = [...seat.skills, ...seat.mcp];
    if (capIds.length === 0) return agent;
    touched = true;
    return { ...agent, capIds };
  });
  if (!touched) return view;
  /* byId 是同一批对象的索引：只换 agents 会让两条读路径看到不同能力。 */
  const byId: typeof view.byId = { ...view.byId };
  for (const agent of agents) byId[agent.id] = agent;
  return { ...view, agents, byId };
}

export interface CollabWorkspaceData {
  view: ReturnType<typeof buildView>;
  board: BoardEntry[];
  /**
   * 合并过项目工卡的席位表（出厂默认 ← seat-config.json）。
   *
   * 面板派活要用它拼任务书：正文说它带什么能力，就必须和真正派出去的授权同源。
   */
  seats: TeamSeat[];
  now: number;
  error: string | null;
  /**
   * 人往黑板写一条：POST /api/board，返回的 entry 立刻并进本地页。
   *
   * dispatch=true 时写板成功后在后台唤醒主 Agent（写板本身不等待）。
   * 机器记录（grant / 归队 之类）不派发，避免自己把自己叫醒。
   */
  post: (
    text: string,
    kind: BoardKind,
    refs?: string[],
    /** `cwd` 供派发时把图片附件读成 ImageContent（见 dispatchBoardEntry）。 */
    options?: {
      dispatch?: boolean;
      attachments?: readonly BoardAttachment[] | undefined;
      cwd?: string | null;
      /** 显式意图：回车提交 = act；只想要一句话结论时传 ask。缺省由 resolveIntent 判。 */
      intent?: DispatchIntent;
      /**
       * 交付策略：两个**必须成对**给。只给一个时后端会拒（半声明比不声明更危险），
       * 所以调用方自己先挡（见 DispatchConfirmBar.policyPayload），这里只负责原样透传。
       */
      deliveryMode?: TaskDeliveryMode;
      mergeAuthority?: MergeAuthority;
    },
  ) => Promise<{ entry: BoardEntry | undefined }>;
  /** 唤醒进度：写板即返回，派发在后台跑，状态从这里读。 */
  dispatchState: DispatchState;
  /** Host 里这个会话有没有活进程（Host 推送是唯一真相，不再主动探活）。 */
  agentRunning: boolean;
  /**
   * 主 Agent 本轮正在输出的末尾一段（Host 每 500ms 节流推）。
   * null = 没在输出 / 已收工：左栏据此画「进行中气泡」，落板即撤。
   */
  parentStreaming: string | null;
  /**
   * 这一轮的计划（plan 工具折叠出来的「第 3/6 步 · 当前步」）。
   * null = 这一轮没写计划（或老 Host 不推参数）。
   */
  plan: PlanProgress | null;
  /** 显式预热：人的真实意图到了才调（输入框聚焦 / 写板前）。 */
  warm: () => void;
}

export function useCollabWorkspace(sessionId: string, paused = false, cwd?: string): CollabWorkspaceData {
  const subagentsSnapshot =
    useSyncExternalStore(subagentsFeed.subscribe, subagentsFeed.getSnapshot, () => null);
  const subagents = subagentsSnapshot?.agents ?? EMPTY_SUBAGENTS;
  const fleet = useSyncExternalStore(fleetFeed.subscribe, fleetFeed.getSnapshot, () => null) ?? EMPTY_FLEET;
  const [board, setBoard] = useState<BoardEntry[]>(() => readBoardCache(sessionId)?.entries ?? []);
  /**
   * 席位工卡：先给出厂默认，拉到项目覆盖再替换。
   *
   * 失败不报错也不阻塞面板 —— 读不到工卡只意味着"按默认能力显示"，
   * 而默认能力本来就是真的（源码里的 TEAM_SEATS）。
   */
  const [seats, setSeats] = useState<TeamSeat[]>(() => [...TEAM_SEATS]);
  useEffect(() => {
    if (!cwd) return;
    let cancelled = false;
    void fetch("/api/collab/seat-config?cwd=" + encodeURIComponent(cwd), { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<{ seats?: TeamSeat[] }>) : null))
      .then((payload) => {
        if (cancelled || !payload?.seats || payload.seats.length === 0) return;
        setSeats(payload.seats);
      })
      .catch(() => {
        /* 工卡读不到就按默认走，不写 error —— 它不是派活失败。 */
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [dispatchState, setDispatchState] = useState<DispatchState>({ state: "idle" });
  const [agentRunning, setAgentRunning] = useState(false);
  /**
   * 本地乐观「在跑」的起点：派发成功后置位，等 Host 的 activity 帧来接管。
   *
   * 没有它时，派发那一刻的推送帧还没带上这一轮（activity 里要么没有条目、
   * 要么还是上一轮的 idle），乐观值会被立刻拍回 false，人看到「1 个在跑」闪一下。
   * 有了它，乐观值只在一个短窗口内优先于推送（见下面的 effect）。
   */
  const dispatchedAtRef = useRef(0);
  /** 外部活信号的最近时刻（**不含**本地乐观值）：看门狗据此判「真的没动静了」。 */
  const lastExternalRef = useRef(0);
  /**
   * 秒表兜底心跳。
   *
   * needsClock 只看 Host 推送的 agentRunning 与 subagents/fleet 状态。这两路都是
   * 「推送」，一旦某一路断了（Host 重启、SSE 卡住、会话被别的窗口接管），
   * running 会停在 false —— 而界面那时明明在跑：状态条的时长不走、右栏进度不动，
   * 人看到的就是「面板没动静」。这不是渲染问题，是判定的输入没有了。
   *
   * 所以加一条独立的墙钟心跳：只要最近 2 分钟里有过任何一路活信号（推送的 running、
   * 或非终态的子 Agent），就继续 tick。没有任何活信号时它自己停，空闲会话依旧零定时器。
   */
  const lastLiveRef = useRef(0);
  const liveSeen = useMemo(
    () =>
      needsClock({
        agentRunning,
        subagents: subagents.filter((agent) => agent.status !== "completed" && agent.status !== "failed" && agent.status !== "cancelled"),
        fleet,
      }),
    [agentRunning, subagents, fleet],
  );
  if (liveSeen) lastLiveRef.current = Date.now();
  const titlesVersion = useSyncExternalStore(subscribeSessionTitles, sessionTitlesVersion, () => 0);
  const headRef = useRef(readBoardCache(sessionId)?.head ?? 0);
  const boardRef = useRef<BoardEntry[]>(board);
  const feed = useMemo(() => boardFeed(sessionId), [sessionId]);
  /**
   * 取消暂停时要补一次拉取。
   *
   * 暂停期间订阅被换成 NO_SUBSCRIBE，推送全丢；恢复时 getSnapshot 只是"当前快照"，
   * 断连那段时间 Host 写入的记录本地一条都没有 —— 面板就停在最后一帧，看着像不渲染。
   * 这里把 head 之后的部分补回来（与首屏同一个增量接口，seq 去重）。
   */
  const wasPaused = useRef(paused);
  useEffect(() => {
    if (!wasPaused.current || paused) {
      wasPaused.current = paused;
      return;
    }
    wasPaused.current = paused;
    let cancelled = false;
    const query = new URLSearchParams({ sessionId, limit: "100" });
    if (headRef.current > 0) query.set("since", String(headRef.current));
    void fetch("/api/board?" + query.toString(), { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { head?: number; entries?: BoardEntry[] } | null) => {
        if (cancelled || !data || !Array.isArray(data.entries) || data.entries.length === 0) return;
        const seen = new Set(boardRef.current.map((row) => row.seq));
        const merged = boardRef.current
          .concat(data.entries.filter((row) => !seen.has(row.seq)))
          .slice(-MAX_BOARD);
        boardRef.current = merged;
        setBoard(merged);
        const head = Math.max(headRef.current, typeof data.head === "number" ? data.head : 0);
        headRef.current = head;
        writeBoardCache(sessionId, merged, head);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [paused, sessionId]);
  /* 黑板推送：Host 一写文件，几十毫秒内到面板；暂停时不订阅。 */
  const frame = useSyncExternalStore(
    paused ? NO_SUBSCRIBE : feed.subscribe,
    feed.getSnapshot,
    () => null,
  );

  const sessionTitle = useMemo(() => {
    // titlesVersion 是订阅信号：缓存变了它就变，用它当 memo 的钥匙。
    void titlesVersion;
    return sessionTitleSnapshot()[sessionId];
  }, [sessionId, titlesVersion]);

  /** 黑板：先用缓存出画面，再按 head 增量拉，seq 去重。 */
  useEffect(() => {
    const cached = readBoardCache(sessionId);
    headRef.current = cached?.head ?? 0;
    boardRef.current = cached?.entries ?? [];
    setBoard(boardRef.current);
    setError(null);
    let cancelled = false;

    const load = async () => {
      try {
        const query = new URLSearchParams({ sessionId, limit: "100" });
        if (headRef.current > 0) query.set("since", String(headRef.current));
        const response = await fetch("/api/board?" + query.toString(), { cache: "no-store" });
        const data = (await response.json()) as {
          head?: number;
          entries?: BoardEntry[];
          error?: string;
        };
        if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
        if (cancelled) return;
        if (typeof data.head === "number") headRef.current = data.head;
        const incoming = data.entries ?? [];
        if (incoming.length > 0) {
          const seen = new Set(boardRef.current.map((entry) => entry.seq));
          const merged = boardRef.current
            .concat(incoming.filter((entry) => !seen.has(entry.seq)))
            .slice(-MAX_BOARD);
          boardRef.current = merged;
          setBoard(merged);
          writeBoardCache(sessionId, merged, headRef.current);
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, paused]);

  /** 增量帧进本地页：按 seq 去重 + 排序，再回写缓存游标。 */
  useEffect(() => {
    if (!frame) return;
    if (frame.head > 0) headRef.current = Math.max(headRef.current, frame.head);
    const seen = new Set(boardRef.current.map((entry) => entry.seq));
    const incoming = frame.entries.filter((entry) => !seen.has(entry.seq));
    if (incoming.length === 0) return;
    const merged = boardRef.current
      .concat(incoming)
      .sort((left, right) => left.seq - right.seq)
      .slice(-MAX_BOARD);
    boardRef.current = merged;
    setBoard(merged);
    writeBoardCache(sessionId, merged, headRef.current);
  }, [frame, sessionId]);

  /**
   * 主 Agent 在不在跑，优先听 Host 的推送（agents 主题）：会话 start/stop 各推一次，
   * 一条流覆盖所有会话，前端零轮询。推送还没到时才用兜底探活。
   */
  const agentsFrame = useSyncExternalStore(agentsFeed.subscribe, agentsFeed.getSnapshot, () => null);
  /** 场预算优先取 agents 流（带主 Agent 活动，更新更及时），缺了回退 subagents 流。 */
  const collabPool = agentsFrame?.pools?.[sessionId] ?? subagentsSnapshot?.pools?.[sessionId] ?? null;
  /**
   * 主 Agent 的活动（工具行/思考）：右栏 Director 的状态、进度与左栏的工具行都吃它。
   * 与黑板是两条腿：黑板是"说完了什么"，这里是"正在干什么"。
   */
  const parentActivity = useMemo(
    () => agentsFrame?.activity.find((item) => item.sessionId === sessionId) ?? null,
    [agentsFrame, sessionId],
  );
  /**
   * 「在不在跑」只认 activity 的 status，不认「会话在注册表里」。
   *
   * agents 帧的 sessions 是**常驻会话集合**：会话拉起来过一次就一直挂在那里，
   * 空闲了也不摘。以前拿它当 running，于是主 Agent 早就停了（agent_end 已把
   * status 压回 idle），面板仍显示 Working / 「1 个在跑」，而 tracks 是 0 ——
   * 人看到的是一个永远"正在处理"却一动不动的主管。
   *
   * 老 Host 不推 activity 时退回 sessions 这个弱信号（否则会永远显示空闲）。
   */
  const pushedRunning = useMemo(() => {
    if (!agentsFrame) return null;
    return activityRunningOf({
      sessionId,
      sessions: agentsFrame.sessions,
      activity: agentsFrame.activity,
      /*
       * 用真实时间而不是组件里的 now：now 只在「需要秒表」时才走针，空闲会话里
       * 它可能停在挂载那一刻 —— 拿它判 stale 会把「十分钟前就停了」算成刚刷新过。
       * 依赖数组仍保留 now：它在走针时触发重算，判据本身不依赖这个变量。
       */
      now: Math.max(now, Date.now()),
    });
  }, [agentsFrame, sessionId, now]);
  useEffect(() => {
    if (pushedRunning === null) return;
    /* 派发后的一小段窗口里，推送的 false 可能是「这一轮还没进 activity」，不是收工。 */
    if (pushedRunning === false && Date.now() - dispatchedAtRef.current < OPTIMISTIC_RUNNING_MS) return;
    setAgentRunning(pushedRunning);
  }, [pushedRunning]);

  /** 外部活信号：Host 推送、子 Agent、舰队。**不含**本地乐观值，看门狗才不会自我续命。 */
  const externalLive = needsClock({ agentRunning: pushedRunning === true, subagents, fleet });
  if (externalLive) lastExternalRef.current = Date.now();
  /**
   * 乐观「在跑」的看门狗。
   *
   * 以前只在「下一次推送到达」或 paused 时回落：推送不来（dev 下 agents 主题安静、
   * Host 重启、SSE 卡住）就一直挂着「1 个在跑 · 0s / 停止」，右栏 Director 卡也一直
   * Working —— 人以为活干着，其实什么都没跑。
   *
   * 判据用外部信号而不是 agentRunning 自己：拿它判会永远「刚刚还有动静」。
   */
  useEffect(() => {
    if (!agentRunning) return;
    const since = Math.max(lastExternalRef.current, dispatchedAtRef.current);
    if (now - since <= ACTIVITY_STALE_MS + OPTIMISTIC_RUNNING_MS) return;
    setAgentRunning(false);
  }, [agentRunning, now]);

  /**
   * 兜底探活：只在两个事件时刻各发一次 —— 面板挂载（首帧后）与窗口重新可见/聚焦。
   * 冷会话顺带预热（同一会话的 ensure 在 dispatch.ts 里并发去重）。
   */
  /*
   * 打开面板既不探活也不预热。
   *
   * 探活要问 Host「这个会话起没起」，答这个问题本身就得先 ensure 一整套
   * AgentSession（读 jsonl、装几十个扩展、连 MCP），于是"只是打开一个对话"
   * 变成"起一整套 agent"。而这块界面要的数据只有黑板和 agents 推送，
   * 两样都是被动订阅 —— 一个字节都不需要会话是热的。
   * 预热改由人的真实意图触发（输入框聚焦 / 真的写板），见 warm。
   */
  useEffect(() => {
    if (paused) setAgentRunning(false);
  }, [paused]);

  /**
   * 进行中气泡的正文：只在「这一轮还在跑」时给。
   *
   * Host 在 message_end 会清空 streaming，这里再兜一次 —— 气泡与正式条目
   * 不能同时存在（同一条话说两遍），所以两侧都按「宁可少显示，不要重复」处理。
   */
  const parentStreaming = useMemo(() => {
    const text = parentActivity?.streaming;
    if (!text) return null;
    return pushedRunning === false ? null : text;
  }, [parentActivity, pushedRunning]);

  /**
   * 气泡撤掉之后接管的那一段（Host 在 message_end 留下的终稿）。
   *
   * 只在「黑板没有同一段话」时给：写进黑板的那条记录才是正式条目，同一个回答
   * 在这儿再画一遍就是"同一条话说两遍"。
   *
   * 判据用正文开头 24 字做匹配 —— 落板文本可能被压成 summary，但正文段通常
   * 原样带过去；匹配不上时宁可多显示一段，也好过把人的回答凭空删掉。
   */
  const parentSettled = useMemo(() => {
    const settled = parentActivity?.settledText;
    if (!settled) return null;
    if (parentStreaming) return null;
    /* 用第一行开头做指纹：落板文本通常是同一段的拷贝，前缀能对上就算接上了。 */
    const head = (settled.text.trim().split("\n")[0] ?? "").trim().slice(0, 24);
    if (head && board.some((entry) => entry.text.includes(head))) return null;
    return settled;
  }, [parentActivity, parentStreaming, board]);

  /** 显式预热：只在人准备说话时调；同一会话的 ensure 在 dispatch.ts 里并发去重。 */
  const warm = useCallback(() => {
    if (paused) return;
    void warmSession(sessionId).catch(() => undefined);
  }, [sessionId, paused]);

  /**
   * 这一轮的计划（3/6 · 当前步）。
   *
   * 协作页没有会话消息流，拿不到 plan 的调用参数；Host 现在把 plan 的参数随 activity
   * 推下来，这里用**和聊天页同一个** applyPlanCall 折叠 —— 两个视图的口径不许分叉，
   * 否则同一份计划在「单 Agent」和「协作」里能显示成不同的步数。
   */
  const plan = useMemo(() => planFromActivity(parentActivity?.toolCalls), [parentActivity]);

  /**
   * 只有真有运行中的 Agent 才需要秒表；空闲时一个定时器都不留。
   * 主 Agent 也算：否则它跑着的时候右栏 Director 的时间与状态都冻住。
   */
  const running = useMemo(
    () => needsClock({ agentRunning, subagents, fleet }),
    [agentRunning, subagents, fleet],
  );
  /**
   * 心跳窗口：最近 2 分钟内见过活信号就保持走针。
   *
   * 用途只有一个 —— 推送断掉时界面不会瞬间冻住（那种"冻住"看起来就是没动静，
   * 而且会一直冻下去）。2 分钟足够覆盖工具调用之间的静默，又不至于让离开后的会话
   * 永远在转。窗口过期后 running 归零，定时器自己撤掉。
   */
  const heartbeat = running || liveSeen;
  /**
   * 每秒推进「现在」，但**只在有 agent 真的在跑时**。
   *
   * 判定本身在 lib/collab/clock.ts（needsClock），有单测钉住 —— 判窄了的症状不是
   * 报错而是界面冻住：now 不变 → buildView 的 memo 一直返回同一份视图。
   *
   * 这一版补的两件事：
   *   1. 窗口隐藏时不 tick —— preload 已经为装饰动画做了同样的事（data-window-hidden），
   *      托盘里的面板不该每秒重算一次视图；
   *   2. 回到前台立刻补一次，否则切回来要等最多 1 秒，耗时数会显示成旧值。
   * 注意 now 是 buildView 的输入之一（同一份 数据+now 必须同一个视图），所以只能
   * 在「需要它变」的时候变：idle 会话一直 tick 会让整棵协作树每秒重渲染，收益为零。
   */
  useEffect(() => {
    if (!heartbeat) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNow(Date.now());
    };
    const timer = setInterval(tick, 1_000);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", tick);
    };
  }, [heartbeat]);

  const post = useCallback(
    async (
      text: string,
      kind: BoardKind,
      refs?: string[],
      /**
       * `cwd` 只用于派发时把附件读成 ImageContent：`/api/files` 只认绝对路径，
       * 少了它图片附件就取不到，模型只能看到一行路径。
       */
      options?: {
        dispatch?: boolean;
        attachments?: readonly BoardAttachment[] | undefined;
        cwd?: string | null;
        intent?: DispatchIntent;
        deliveryMode?: TaskDeliveryMode;
        mergeAuthority?: MergeAuthority;
      },
    ) => {
      /**
       * 同一条内容 10 秒内重复提交 → 认成同一条。
       *
       * 面板"没反应"时人会连点，黑板就多出几份相同的记录、队列也多几条无效的
       * follow_up。这里直接返回已有那条：不重复写板，也不重复唤醒。
       */
      const normalized = text.trim();
      if (normalized) {
        const now = Date.now();
        const duplicate = [...boardRef.current]
          .reverse()
          .find((row) => row.kind === kind && row.text.trim() === normalized && now - row.at < 10_000);
        if (duplicate) return { entry: duplicate };
      }
      const response = await fetch("/api/board", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          text,
          kind,
          ...(refs ? { refs } : {}),
          ...(options?.attachments && options.attachments.length > 0
            ? { attachments: options.attachments }
            : {}),
          /* 成对才发：半声明会被 Host 拒，而一次被拒的派活人看不出原因。 */
          ...(options?.deliveryMode && options?.mergeAuthority
            ? { deliveryMode: options.deliveryMode, mergeAuthority: options.mergeAuthority }
            : {}),
        }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        entry?: BoardEntry;
        error?: string;
      };
      if (!response.ok || data.error) throw new Error(data.error ?? "HTTP " + response.status);
      const entry = data.entry;
      if (entry) {
        const merged = boardRef.current.some((row) => row.seq === entry.seq)
          ? boardRef.current
          : boardRef.current.concat([entry]).slice(-MAX_BOARD);
        boardRef.current = merged;
        setBoard(merged);
        writeBoardCache(sessionId, merged, Math.max(headRef.current, entry.seq));
      }
      /* 写板之后才唤醒：后台派发，写板立即返回，UI 不会停在「发送中」。 */
      if (options?.dispatch && entry) {
        /**
         * 先定意图再派：判成 ask 就是冻结手脚，判成 act 才允许改代码/派活。
         * 显式（人按了回车）优先，缺省才让词表兜底 —— 依据也一起记进状态，判错时看得见。
         */
        const intent = resolveIntent(entry, options.intent);
        const intentSource = options.intent ? ("explicit" as const) : ("heuristic" as const);
        setDispatchState({ state: "sending", intent, intentSource });
        /* 附件先读成 ImageContent：/api/files 只认绝对路径，所以必须带 cwd。 */
        void boardImagesForModel(options?.cwd ?? null, entry.attachments)
          .catch(() => [])
          .then((images) => dispatchBoardEntry(sessionId, entry, undefined, images, intent))
          .then(async (mode) => {
            /* 主 Agent 正在跑 → 这条只能排队：把"第几位"读出来，别让人以为丢了。 */
            const queued = mode === "follow_up" ? await probeFollowUpDepth(sessionId) : 0;
            setDispatchState({ state: "sent", mode, intent, intentSource, ...(queued > 0 ? { queued } : {}) });
            dispatchedAtRef.current = Date.now();
            setAgentRunning(true);
          })
          .catch((cause: unknown) => {
            setDispatchState({
              state: "error",
              message: cause instanceof Error ? cause.message : String(cause),
            });
            /**
             * 派发失败就把「在跑」收回去。
             *
             * 以前只记录错误：agentRunning 停在 true，状态条于是继续显示
             * 一位永远不动的在跑席位（还带着一个荒谬的时长），人以为活干着、
             * 其实一个字都没派出去。失败即不忙，这是唯一诚实的说法。
             */
            setAgentRunning(false);
          });
      }
      return { entry };
    },
    [sessionId],
  );

  const view = useMemo(
    () =>
      withSeatCaps(
        buildView({
          sessionId,
          ...(sessionTitle ? { sessionTitle } : {}),
          ...(collabPool ? { pool: collabPool } : {}),
          subagents,
          fleet,
          board,
          team: true,
          parentWorking: agentRunning,
          parentActivity: parentSettled ? { ...parentActivity, settledText: parentSettled } : parentActivity,
          /* 派生层不读系统时间：把"现在"传进去，同一份数据 + 同一个 now 必然得出同一个视图。 */
          now,
        }),
        seats,
      ),
    /**
     * now 刻意**不在**依赖里。
     *
     * 它在 buildView 里只影响三处与时间有关的判定（进行中调用、租约过期、triage），
     * 而这三处都自带分钟级容差；把它放进依赖，每秒一次的时间推进就会让
     * view / groups / caps / gate 整张图重算一遍，消费 view 的子树也全部重渲染。
     * 需要逐秒变的地方（时长、进度）自己持有小定时器，见 CollabStream / NodeCard。
     */
    // eslint-disable-next-line react-hooks/exhaustive-deps -- now 只影响分钟级判定，见上
    [sessionId, sessionTitle, subagents, fleet, board, agentRunning, parentActivity, parentSettled, seats, collabPool],
  );

  return { view, board, seats, now, error, post, dispatchState, agentRunning, parentStreaming, plan, warm };
}
