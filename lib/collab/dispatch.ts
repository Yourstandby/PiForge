"use client";

/**
 * 黑板 → Agent 的派发：人往黑板写一条之后，把这件事真正交给主 Agent。
 *
 * 关键事实（agent-host/rpc-manager.ts 的 prompt 分支）：prompt 是 fire-and-forget，
 * 会话活着时几毫秒就返回；慢只可能是「Host 里没有活进程」，Next 路由于是走冷启动
 * ensure（几百 MB jsonl + 扩展加载）。所以这里：
 *   1. 先探活（GET /api/agent/[id] 的 running），拿到真相再决定怎么派；
 *   2. 每个请求都带 AbortController 超时，绝不让 UI 无限「发送中」；
 *   3. 冷会话走一次长超时的 prompt（冷启动成功就真的能跑），409 信任闸门给人话提示。
 */
import type { BoardEntry } from "@contract/domains/board";
import type { SessionStats } from "@/hooks/agent-session/session-stats";
import type { ContextBudget } from "@/lib/pi-types";
import { TEAM_SEATS, findSeat, type TeamSeat } from "./team.ts";
import { assertDataPlaneText } from "./control-plane.ts";
import {
  DISPATCH_HINT_ACT,
  DISPATCH_HINT_ASK,
  type DispatchIntent,
} from "./dispatch-hints.ts";

/**
 * 随 prompt 一起送到模型的一张图（pi/agent-host 的 ImageContent 形状）。
 * 类型在这里声明而不是去 import attachment.ts：那个模块绑着浏览器 API 与 @/ 别名，
 * 测试环境（node --test）加载不了，dispatch 就再也测不动了。
 */
export type DispatchImage = { type: "image"; data: string; mimeType: string };

export type DispatchMode = "prompt" | "follow_up";

/** 冷启动要加载大会话，给足 3 分钟；热会话通常 <100ms 返回。 */
export const DISPATCH_TIMEOUT_MS = 180_000;
const FOLLOW_UP_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 5_000;

/** 组装给主 Agent 的派发指令：只带定位信息 + 下一步，不重复黑板原文。 */
/** 默认席位的固定能力清单：写进每一次派发，主 Agent 才知道该把什么交给谁。 */
export function seatRoster(): string {
  return TEAM_SEATS.map(
    (seat) =>
      seat.name + "（" + seat.role + " · skill " + (seat.skills.join("/") || "无") + " · MCP " + (seat.mcp.join("/") || "无") + "）",
  ).join("；");
}

/**
 * 一句话的问题不该按"项目"派发：带一堆席位/流程只会让模型写一段计划来回答"动效起来了吗"。
 * 规则很简单 —— 提问，或正文很短，就走轻量回答；只有明确的长任务才展开席位与拆解。
 *
 * 轻量回答只压缩"怎么答"，不冻结"能不能动手"：短命��也可能就是"帮我落实/改这个文件"。
 * 以前这里连 spawn_agent 与改代码一起禁掉，人对 agent 说"帮我落实"时反而被这条派发文案
 * 挡住，只能反复要求"允许改代码"。禁令现在只留回答篇幅，动手许可由人另给（见下）。
 */
function isQuickAsk(entry: BoardEntry): boolean {
  if (entry.kind === "question") return true;
  if (entry.kind !== "note") return false;
  return entry.text.trim().length <= 80;
}

/** 这条记录点名了哪个席位（refs 的 assign:<seat> 或正文 @Coder/@UI/@QA/@Ops）。 */
export function mentionedSeat(entry: BoardEntry): TeamSeat | null {
  for (const ref of entry.refs ?? []) {
    const m = /^assign:(?:seat:)?([a-z][a-z0-9_-]*)$/i.exec(ref.trim());
    const seat = m ? findSeat(m[1]!) : undefined;
    if (seat) return seat;
  }
  const inline = /(?:^|[\s，。；、,;:！!？?])@([a-z]+)(?![a-z0-9_-])/i.exec(entry.text.trim());
  return inline ? findSeat(inline[1]!) ?? null : null;
}

/**
 * 人是否在正文里明确放行动手（改代码 / 派子 Agent）。
 * 有放行时不再追加"不要 spawn_agent"这类冻结条款——人以当轮消息为准。
 */
const GO_AHEAD =
  /(允许|可以|直接)(改代码|改|动手|实现|落地|修)|帮我(修复|改|实现|落实|做完)|(改|修|写|实现)(一下|掉|好)?(这个|它|代码)|不要只(回答|回帖)|允许\s*(spawn|派)/;
export function allowsWork(entry: BoardEntry): boolean {
  return GO_AHEAD.test(entry.text);
}

/**
 * 这一轮到底该动手，还是只要一句话。
 *
 * 判据优先用**显式意图**（调用方知道人按的是哪个键、点的是哪个按钮），词表只是兜底：
 * 正则永远漏词 —— 「修复」「优化」「继续」「完成剩余待办」这几个真实的请求全都不在
 * GO_AHEAD 里，于是它们被当成「只答一句」，面板里连续几轮只有散文、一个席位都没动。
 * 缺省方向取 act（默认动手）：停下不发是可以恢复的浪费，误冻结则让人以为 agent 坏了。
 */
export function resolveIntent(entry: BoardEntry, explicit?: DispatchIntent): DispatchIntent {
  if (explicit) return explicit;
  if (entry.kind === "question") return "ask";
  /** 正文本身就是疑问句（问「是什么/为什么/吗」）→ 只答，别动手。 */
  const text = entry.text.trim();
  if (/[吗呢么]$|？|\?\s*$/.test(text)) return "ask";
  if (GO_AHEAD.test(text)) return "act";
  /**
   * 其余一律 act：没认出动作词不等于人没派活。
   *
   * 旧的 askOnly 把「没命中词表」当成「只想问一句」，于是「完成剩余待办」「继续」
   * 这类明确的活也被冻住 —— 词表漏一个词，人就丢一轮。方向反过来才安全。
   */
  return "act";
}

export function buildDispatchMessage(
  entry: BoardEntry,
  visibleImages = 0,
  /** 缺省 = 由 resolveIntent 判定；调用方知道人的真实动作时应显式传（回车=act）。 */
  intent?: DispatchIntent,
): string {
  const refs = entry.refs && entry.refs.length > 0 ? " refs=" + entry.refs.join(",") : "";
  /**
   * 附件怎么描述，取决于图有没有真的随消息给出（= prompt 的 images 字段）。
   *
   * 以前一律写「本轮消息本身不含图片，必须先 read」：图和正文不同路，
   * 模型照实回「看不到」，人以为贴图功能没做。现在有几张送到了就说几张，
   * 只有**送不到**的那部分才要求 read —— 描述必须与实际投递一致。
   */
  const paths = (entry.attachments ?? []).map((item) => item.path).join("、");
  const imageCount = (entry.attachments ?? []).filter((item) => item.kind === "image").length;
  const files =
    entry.attachments && entry.attachments.length > 0
      ? "\n附件 " +
        entry.attachments.length +
        " 个（" +
        (visibleImages > 0
          ? "其中 " +
            visibleImages +
            " 张图已随本条消息直接给出，可以直接看，不必再 read" +
            (imageCount > visibleImages ? "；剩下 " + (imageCount - visibleImages) + " 张图未送达，要 read" : "") +
            (entry.attachments.length > imageCount ? "；文件类附件要 read" : "")
          : imageCount > 0
            ? "图片未能随消息带过来，必须先 read 下面这些路径，不要凭文件名猜，也不要说看不到"
            : "只是路径，需要时 read 下面这些路径，不要凭文件名猜") +
        "）：" +
        paths
      : "";
  /**
   * 点名了席位的消息必须走派活模板：这条优先于下面的长/短判据（含 question）。
   * 反面：短消息模板会明说「直接回答」并授权自己动手，人点名的席位永远不会被拉起。
   */
  const named = mentionedSeat(entry);
  if (named) {
    return [
      "【协作黑板】#" + entry.seq + " [" + entry.kind + "] " + entry.text + refs + files,
      "【派活】人已经点名把这条交给「" + named.name + "」席位（" + named.role + "）。你是指挥，不要自己接手改代码。",
      '动作：用 board 工具 post 一条任务，assign:[{seat:"' + named.id + '", task:"<从上面正文提炼一句>", files:["<这条要动的文件>"]}]；refs 写 assign:' + named.id + "。",
      "正文首行必须是「改动范围：<文件列表>」—— 没有这一行 Host 会拦下并将不派出去。人没写文件时，你根据正文与附件路径自己给出范围。",
      "派不出去就 post 一条 kind=question 说明卡在哪（缺范围/缺权限/缺凭据），不要自己动手改代码。",
      named.id ? "派完在这条黑板上回一句「已派给 " + named.name + "」。" : "",
    ].filter(Boolean).join("\n");
  }
  if (isQuickAsk(entry)) {
    /* 短消息只压缩篇幅，是否动手由 resolveIntent 判：显式意图优先，词表只兜底。 */
    const askOnly = resolveIntent(entry, intent) === "ask";
    return [
      "【协作黑板】人问了一句，直接回答。",
      "#" + entry.seq + " [" + entry.kind + "] " + entry.text + refs + files,
      askOnly
        /* 不再要求「用 board post 回一条 answer」：Host 一轮结束会把这轮回答镜像进板
           （board-mirror.ts），模型再回一帖就会同一条回答出现两遍。 */
        ? DISPATCH_HINT_ASK
        : DISPATCH_HINT_ACT,
    ].join("\n");
  }
  return [
    "【协作黑板】#" + entry.seq + " [" + entry.kind + "] " + entry.text + refs + files,
    "席位：" + seatRoster() + "。",
    "派活：默认 fleet 的 launch（常驻、能续问、改动就在当前工作区）；只读调查用 spawn_agent，跨多文件大重构才用 orchestrator 的 spawn。",
    "board post 的 refs 写 assign:<coder|ui|qa|ops>，正文写清这次只动哪些文件（fleet 共享同一个 checkout）。拆完每步回写 board。",
    /*
     * 文件范围从「建议」升成「格式要求」。
     *
     * 背景：多路派活共用同一个 checkout，范围只要含糊，两个 worker 就会改到
     * 同一批文件上，冲突只能靠人工回滚。以前这句是"写清只动哪些文件"——
     * 读起来像劝告，模型经常只写一句任务描述就派出去。改成要求正文首行带
     * 固定的「改动范围：」前缀，主 Agent 自己也会因此先想清楚边界。
     */
    "派活正文首行必须是「改动范围：<glob 或文件列表>」，再写任务与验收命令；没有这一行就等于没界定边界，两个 worker 会撞在同一个文件上。",
  ].join("\n");
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Host 里这个会话有没有活进程：冷会话的 prompt 会触发几分钟的 ensure。 */
export async function probeSessionRunning(sessionId: string): Promise<boolean> {
  try {
    return await withTimeout(async (signal) => {
      const response = await fetch("/api/agent/" + encodeURIComponent(sessionId), { cache: "no-store", signal });
      const body = (await response.json().catch(() => ({}))) as { running?: boolean };
      return response.ok && body.running === true;
    }, PROBE_TIMEOUT_MS);
  } catch {
    return false;
  }
}

/**
 * 同一会话只 ensure 一次：面板重挂载、切栏、多次触发都不会重复加载。
 * 失败不缓存 —— 信任/冷启动是可恢复的状态。
 */
const warmInflight = new Map<string, Promise<"warm" | "needs-trust" | "error">>();

/** 预热：让 Host 建好这个会话的 RpcSession；冷启动的几秒钟花在这里，不花在派发上。 */
export function warmSession(sessionId: string): Promise<"warm" | "needs-trust" | "error"> {
  const existing = warmInflight.get(sessionId);
  if (existing) return existing;
  const task = warmOnce(sessionId).finally(() => {
    warmInflight.delete(sessionId);
  });
  warmInflight.set(sessionId, task);
  return task;
}

async function warmOnce(sessionId: string): Promise<"warm" | "needs-trust" | "error"> {
  try {
    const outcome = await withTimeout(async (signal) => {
      const response = await fetch("/api/agent/" + encodeURIComponent(sessionId) + "/warm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
      });
      if (response.status === 409) return "needs-trust" as const;
      return response.ok ? ("warm" as const) : ("error" as const);
    }, DISPATCH_TIMEOUT_MS);
    return outcome;
  } catch {
    return "error";
  }
}

/**
 * 主 Agent 正在跑时，新消息进的是 follow_up 队列 —— 读一下排在第几位。
 *
 * 这条信息是"看起来没反应"的正面解药：人以为消息丢了，其实它在等这一轮结束。
 * 读不到就返回 0（界面只说"已排队"，不编造具体位次）。
 */
/** 把 Host 的原始报错换成一句人话；原文留在 hint 里供排查。 */
export function humanizeDispatchError(message: string): { text: string; raw: string | null } {
  const raw = message.trim();
  /**
   * 舰队槽位满了：Host 的原话是英文 + 一句「自己去停一个」，人在中文面板上连着
   * 看到五条只会当成系统坏了，看不出真正要做的只有一件事 —— 腾一个槽位。
   */
  if (/fleet\s+is\s+full|max_fleet/i.test(raw)) {
    const limit = /limit\s+(\d+)/i.exec(raw)?.[1];
    const span = limit ? limit + " 个" : "全部";
    return {
      text: "舰队槽位满了（最多 " + span + " Agent 都在跑）：先在右栏停掉一个，或等它跑完再派这一单。",
      raw,
    };
  }
  if (/timed out|timeout|ETIMEDOUT/i.test(raw) || /\b5\d\d\b/.test(raw)) {
    return { text: "Host 没有响应（服务可能正在重启）。可以稍等几秒重试，或回单 Agent 把会话唤醒一次。", raw };
  }
  if (/NEEDS_TRUST/i.test(raw)) return { text: "会话还没完成授权：去单 Agent 发一条消息，再回来派活。", raw };
  if (/session not found|ENOENT|not running/i.test(raw)) return { text: "会话不在了（可能已关闭或重启）。新开一个会话再派。", raw };
  if (/fetch failed|network|ECONNREFUSED/i.test(raw)) return { text: "连不上本地 Host：确认 PiForge 主进程还在运行。", raw };
  return { text: raw, raw: null };
}
export async function probeFollowUpDepth(sessionId: string): Promise<number> {
  try {
    return await withTimeout(async (signal) => {
      const response = await fetch("/api/agent/" + encodeURIComponent(sessionId), { cache: "no-store", signal });
      const body = (await response.json().catch(() => ({}))) as {
        state?: { followUpQueue?: { items?: unknown[] } };
      };
      const items = body.state?.followUpQueue?.items;
      return Array.isArray(items) ? items.length : 0;
    }, PROBE_TIMEOUT_MS);
  } catch {
    return 0;
  }
}

/** 读当前思考档位（GET /api/agent/[id] 的 state.thinkingLevel），失败返回 null。 */
export async function readThinkingLevel(sessionId: string): Promise<string | null> {
  try {
    return await withTimeout(async (signal) => {
      const response = await fetch("/api/agent/" + encodeURIComponent(sessionId), { cache: "no-store", signal });
      const body = (await response.json().catch(() => ({}))) as {
        state?: { thinkingLevel?: string };
      };
      return body.state?.thinkingLevel ?? null;
    }, PROBE_TIMEOUT_MS);
  } catch {
    return null;
  }
}

/** 切思考档位：拆解/派发这类"判断优先级"的轮次不需要深度思考。 */
export async function setThinkingLevel(sessionId: string, level: string): Promise<boolean> {
  try {
    await postCommand(sessionId, { type: "set_thinking_level", level }, PROBE_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

/**
 * 中止当前这一轮。
 *
 * 卡住的典型形态：Host 仍判 streaming（prompt 全被拒成排队），但事件流早停了。
 * 这时唯一可靠的自救是先 abort 把状态清干净，再发新的 prompt —— 面板给出按钮，
 * 不自动猜（自动 abort 可能杀掉正在跑的长工具）。
 */
export async function abortSession(sessionId: string): Promise<boolean> {
  try {
    await postCommand(sessionId, { type: "abort" }, 10_000);
    return true;
  } catch {
    return false;
  }
}

/**
 * 停掉一位协作 Agent：按它的**席位**分流到它自己的停止通道。
 *
 * 这里曾经统一走 abortSession(agentId) —— 而 /api/agent/:id 认的是 pi 会话 id，
 * 子 Agent 的 id 打进去只会拿到 404：面板写一行「打断失败：这个会话没在跑」，
 * agent 照旧在跑；它收工后主 Agent 还会被自动唤醒，再派一份一模一样的活。
 *
 * 映射与抽屉里的停止按钮一致：fleet / herdr 走 /api/fleet（同一 herdr.stop），
 * 一次性与常驻子 Agent 走 /api/subagents；Director 才是真的会话，走 abort。
 */
export async function stopCollabAgent(
  agent: { id: string; seat?: string },
  sessionId: string,
): Promise<boolean> {
  if (agent.seat === "parent") return abortSession(sessionId);
  const path = agent.seat === "fleet" ? "/api/fleet" : "/api/subagents";
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "stop", id: agent.id }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!response.ok || body.error) return false;
    return body.ok !== false;
  } catch {
    return false;
  }
}

async function postCommand(
  sessionId: string,
  command: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  let timedOut = false;
  try {
    /* 把响应体带回去：泳道切换要看 Host 的闸门结论（ok / reason / blockedBy），
       只回 void 的话面板只能假装切成功了。 */
    return await withTimeout(async (signal) => {
      const response = await fetch("/api/agent/" + encodeURIComponent(sessionId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
        signal,
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (response.status === 409) throw new Error("NEEDS_TRUST");
      if (!response.ok || body.error) {
        throw new Error((body.error ?? "HTTP " + response.status) + " (HTTP " + response.status + ")");
      }
      /**
       * 路由把 Host 的返回值包在 data 里（{ success: true, data }，见
       * app/api/agent/[id]/route.ts），而且 HTTP 照样是 200。
       *
       * 直接读顶层就会拿到 ok=undefined —— 表现是「切换失败：未知原因」，可 Host
       * 其实已经把泳道切了、黑板也写了「进入协作模式」。解一层再交给调用方。
       */
      const wrapped = body as { data?: unknown };
      const payload = wrapped.data;
      return (payload && typeof payload === "object" ? payload : body) as Record<string, unknown>;
    }, timeoutMs);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") timedOut = true;
    if (timedOut) throw new Error("TIMEOUT");
    throw error;
  }
}

/**
 * @returns 用了哪条命令：prompt = 新开一轮；follow_up = 主 Agent 正在跑，排进队列。
 */
export async function dispatchBoardEntry(
  sessionId: string,
  entry: BoardEntry,
  timeoutMs = DISPATCH_TIMEOUT_MS,
  /**
   * 已编码好的图片附件（由调用方用 cwd 读盘 + 降采样得到，见 boardImagesForModel）。
   * 传进来而不是在这里读：这个模块要保持能在 node 测试里跑。
   */
  images: readonly DispatchImage[] = [],
  /** 显式意图：调用方知道人按了什么（回车=act）时传；缺省走 resolveIntent。 */
  intent?: DispatchIntent,
): Promise<DispatchMode> {
  /* 正文里「几张图已给出」必须与实际投递一致，否则模型会照实答「看不到」。 */
  const message = buildDispatchMessage(entry, images.length, intent);
  const clientMessageId = "board-" + entry.seq + "-" + Date.now();
  /* 和主对话同一条链路：images 一路到 agent-host 的 prompt 分支 → 模型的 ImageContent。 */
  const withImages = images.length > 0 ? { images } : {};
  try {
    await postCommand(sessionId, { type: "prompt", message, clientMessageId, ...withImages }, timeoutMs);
    return "prompt";
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (text === "NEEDS_TRUST") {
      throw new Error("会话未运行：先去「单 Agent」发一条消息完成信任，再回来派发。");
    }
    if (text === "TIMEOUT") {
      throw new Error("唤醒超时：会话可能在冷启动或模型无响应。打开一次「单 Agent」把会话热起来，再重发。");
    }
    if (/streaming|busy|E_BUSY|in progress/i.test(text)) {
      await postCommand(sessionId, { type: "follow_up", message, ...withImages }, FOLLOW_UP_TIMEOUT_MS);
      return "follow_up";
    }
    throw new Error(text);
  }
}

/**
 * 发一条 follow-up（**不经过黑板**）。
 *
 * 收尾守卫用它把「带活停手」续上一轮。为什么不复用 dispatchBoardEntry：那条路径要一条
 * BoardEntry，会占一个 seq、还会被渲染成板上的一条记录 —— 而这不是「谁说了什么」，
 * 是系统自己的一次补漏。走同一条 postCommand 通道，但不当板上的事。
 */
export async function sendFollowUp(
  sessionId: string,
  message: string,
  timeoutMs = FOLLOW_UP_TIMEOUT_MS,
): Promise<void> {
  /* 自动通道的闸：控制意图不许当文本发（判据在 lib/collab/control-plane.ts）。 */
  assertDataPlaneText(message, "follow-up 通道");
  await postCommand(
    sessionId,
    { type: "follow_up", message, clientMessageId: "guard-" + Date.now() },
    timeoutMs,
  );
}

/**
 * 读一次会话状态（get_state）。
 *
 * 计费条要的三样东西只在 Host 的 state 里：sessionStats（token 分项与缓存命中）、
 * contextBudget（上下文占比的分母）、model.provider（上游额度按它查）。
 * 协作面板不该为这三行数字把整个 useAgentSession 拉起来 —— 那会多一条 SSE、
 * 多一次会话注册。
 */
export async function readAgentState(sessionId: string): Promise<{
  stats: SessionStats | null;
  budget: ContextBudget | null;
  providerId: string | null;
} | null> {
  const body = await postCommand(sessionId, { type: "get_state" }, 20_000);
  const state = (body.state ?? body) as {
    sessionStats?: SessionStats | null;
    contextBudget?: ContextBudget | null;
    model?: { provider?: string };
  };
  return {
    stats: state.sessionStats ?? null,
    budget: state.contextBudget ?? null,
    providerId: typeof state.model?.provider === "string" ? state.model.provider : null,
  };
}

/**
 * 切换泳道：协作 ↔ 单 Agent。
 *
 * 闸门在 Host 侧（streaming / 脏工作区），这里只负责发命令并把结论带回来 ——
 * 面板不自己判断能不能切，否则两处判据迟早不一致。
 */
export async function sendCollabLane(
  sessionId: string,
  mode: "solo" | "collab",
  options: { allowDirty?: boolean; timeoutMs?: number } = {},
): Promise<{ ok: boolean; mode: string; reason?: string | null; blockedBy?: string[] }> {
  const body = await postCommand(
    sessionId,
    { type: "collab_lane", mode, ...(options.allowDirty ? { allowDirty: true } : {}) },
    options.timeoutMs ?? 30_000,
  );
  return {
    ok: body.ok === true,
    mode: typeof body.mode === "string" ? body.mode : mode,
    reason: typeof body.reason === "string" ? body.reason : null,
    blockedBy: Array.isArray(body.blockedBy) ? body.blockedBy.map(String) : [],
  };
}

