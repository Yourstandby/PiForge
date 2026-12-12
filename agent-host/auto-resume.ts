/**
 * 子 Agent 交付后自动唤醒主 Agent。
 *
 * 为什么需要它：一轮结束主 Agent 就静止，子 Agent 跑完只是往黑板写了一行 ——
 * 没人叫醒它。于是「派活 → 等 → 结果回来」之后必须人再喂一句，它才接着拆。
 * 这段人工往返是整条链里最没信息量的等待。
 *
 * 三条防线（自动唤醒最容易变成烧钱循环，必须先设好边界）：
 *   1. 只唤醒「交付成功」的那一次（ok=true），need_help/failed 一律不自动续 ——
 *      失败该人判断，自动重试正是循环的起点。
 *   2. 每个会话每 10 分钟最多自动唤醒 MAX_RESUMES 次。
 *   3. PIFORGE_AUTO_RESUME=0 一键关闭（与其它省钱阀门同一套开关习惯）。
 *
 * 2026-12 追加第二条来源：**后台进程终态**（run_bg 起的 dev server / 长任务）。
 * 它和子 Agent 交付是同一种「远处发生了一件事，主 Agent 正在静止」的场景，
 * 所以复用同一套唤醒链路、同一份次数上限、同一个开关 —— 不另开一条路。
 * 区别只在文案与指纹（process:<id>:<状态>），并且**只在人对它说过要等**时唤醒：
 * 一个聊天用的进程结束不该把会话叫醒。
 */
import type { BoardEntry } from "../contract/domains/board.ts";

import { supervisionWakeLedger } from "./wake-classify.ts";

/** 同一会话 10 分钟内最多自动唤醒几次。 */
const MAX_RESUMES = 6;
/** 计数窗口。 */
const WINDOW_MS = 10 * 60_000;

interface ResumeCounter {
  count: number;
  windowStart: number;
}

const counters = new Map<string, ResumeCounter>();

/** 测试与重载用。 */
export function resetAutoResumeForTest(): void {
  counters.clear();
}

export function autoResumeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PIFORGE_AUTO_RESUME !== "0";
}

/**
 * 进程终态默认不唤醒：这是「人要求等」才有的行为。
 *
 * 默认关的理由与 auto-resume 的初衷一致 —— 唤醒 = 花一次完整的模型轮次。
 * 一个随手起的 dev server 崩了，多一次空转的成本比人多打一句更高。
 * 子 Agent 交付另有一条走通了的路径，不必一起关，所以开关是分开的。
 */
export function processWakeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PIFORGE_PROCESS_WAKE === "1";
}

/**
 * 「人刚叫停」的一次性豁免。
 *
 * 打断子 Agent 之后，它那一轮仍会收尾并回一条交付；不挡住这次唤醒，主 Agent 立刻
 * 醒来按黑板再派一份 —— 人看到的就是「我刚打断，它又派活」。这里记一次豁免，只抵掉
 * 紧接着的那一次唤醒（SUPPRESS_WINDOW_MS 内有效），不做长期静音：真交付仍要被看见。
 */
const suppressOnce = new Map<string, number>();
const SUPPRESS_WINDOW_MS = 5 * 60_000;

/** 人刚停掉这个会话的一位下属：下一次自动唤醒直接跳过。 */
export function suppressAutoResumeOnce(sessionId: string, now: number = Date.now()): void {
  suppressOnce.set(sessionId, now);
}

function consumeSuppression(sessionId: string, now: number): boolean {
  const at = suppressOnce.get(sessionId);
  if (at === undefined) return false;
  suppressOnce.delete(sessionId);
  return now - at <= SUPPRESS_WINDOW_MS;
}

/** 测试用：清掉豁免记录。 */
export function resetAutoResumeSuppressionForTest(): void {
  suppressOnce.clear();
}

/** 还能不能再自动唤醒一次（纯判定，便于单测）。 */
export function canAutoResume(
  sessionId: string,
  now: number,
): boolean {
  const counter = counters.get(sessionId);
  if (!counter) return true;
  if (now - counter.windowStart > WINDOW_MS) return true;
  return counter.count < MAX_RESUMES;
}

function recordResume(sessionId: string, now: number): void {
  const counter = counters.get(sessionId);
  if (!counter || now - counter.windowStart > WINDOW_MS) {
    counters.set(sessionId, { count: 1, windowStart: now });
    return;
  }
  counter.count += 1;
}

export interface AutoResumeInput {
  /** 父会话（主 Agent）。 */
  sessionId: string;
  /** 刚写进黑板的那条交付记录：唤醒消息就用它（与人工派发同一条链路）。 */
  entry: BoardEntry;
  /** 谁的交付（写进日志用）。 */
  deliveredBy: string;
  now?: number;
}

export interface ProcessWakeInput {
  /** 父会话（主 Agent）。 */
  sessionId: string;
  /** 进程 id（run_bg 给的）。 */
  processId: string;
  /** 进程名（给人看的：dev / build …）。 */
  name: string;
  /** 终态：自然退出 / 崩了。 */
  status: "exited" | "crashed";
  exitCode: number | null;
  /** 最近若干行输出（截断后作为唤醒消息的证据）。 */
  tail?: string;
  now?: number;
}

/**
 * 后台进程终态 → 唤醒主 Agent，把终态作为一条**像人说的话**送回去。
 *
 * 走的是同一条 dispatchBoardEntry，所以「正在跑就排队」这件事是免费的：
 * 会话在忙 → follow_up 队列，空闲 → 直接开一轮。
 *
 * 只做判定与派发，不碰进程本身（那是 desktop-process-extension 的事）。
 */
export async function maybeWakeOnProcessExit(
  input: ProcessWakeInput,
): Promise<"prompted" | "queued" | "skipped"> {
  if (!processWakeEnabled()) return "skipped";
  if (!autoResumeEnabled()) return "skipped";
  const now = input.now ?? Date.now();
  const wake = supervisionWakeLedger.classify(
    {
      kind: "signal",
      fingerprint: "process:" + input.processId + ":" + input.status + ":" + (input.exitCode ?? ""),
      goalRelevant: true,
    },
    now,
  );
  if (wake.action === "absorb") return "skipped";
  if (!canAutoResume(input.sessionId, now)) return "skipped";
  const code = input.exitCode === null ? "" : " · code " + input.exitCode;
  const headline =
    "后台进程 " + input.name + " 已" + (input.status === "crashed" ? "异常结束" : "结束") + code;
  const tail = (input.tail ?? "").trim().slice(-1200);
  try {
    const { dispatchBoardEntry } = await import("../lib/collab/dispatch.ts");
    recordResume(input.sessionId, now);
    const entry = {
      id: "process-exit-" + input.processId + "-" + now,
      seq: now,
      /* 作者用系统身份：这确实不是人写的，读板时不该伪装成人在派活。 */
      author: { id: "system", name: "后台进程", role: "system" },
      kind: "note",
      text: headline,
      summary: headline + "（" + input.name + "）",
      detail: tail || undefined,
      refs: ["process:" + input.processId],
      at: now,
    } as unknown as BoardEntry;
    const mode = await dispatchBoardEntry(input.sessionId, entry);
    return mode === "follow_up" ? "queued" : "prompted";
  } catch (error) {
    if (process.env.PIFORGE_DEBUG_BOARD === "1") {
      console.error("[process-wake]", input.processId, error instanceof Error ? error.message : error);
    }
    return "skipped";
  }
}

/**
 * 尝试唤醒主 Agent。返回做了什么，便于日志与测试：
 *   prompted = 开了一轮新 turn；queued = 它正在跑，排进 follow-up；skipped = 按规则不动。
 */
export async function maybeAutoResume(
  input: AutoResumeInput,
): Promise<"prompted" | "queued" | "skipped"> {
  const now = input.now ?? Date.now();
  if (!autoResumeEnabled()) return "skipped";
  /* 人刚按了停止：这一单的收尾不再叫醒主 Agent（它正等着你停，不是等人再派活）。 */
  if (consumeSuppression(input.sessionId, now)) return "skipped";
  /**
   * 同一份交付只唤醒一次：重复的「我交付了」不是新信息。
   * 指纹用「谁交付的 + 板上第几条」—— 同一写方重放同一条记录会被吸收，
   * 换了人、或换了记录，就照常叫醒。
   */
  const wake = supervisionWakeLedger.classify(
    {
      kind: "signal",
      fingerprint: "delivery:" + input.deliveredBy + ":" + input.entry.seq,
      goalRelevant: true,
    },
    now,
  );
  if (wake.action === "absorb") return "skipped";
  if (!canAutoResume(input.sessionId, now)) return "skipped";
  try {
    /* 动态 import：这条链路要经 lib/collab/dispatch（HTTP 回环），模块加载期不该拖进来。 */
    const { dispatchBoardEntry } = await import("../lib/collab/dispatch.ts");
    recordResume(input.sessionId, now);
    const mode = await dispatchBoardEntry(input.sessionId, input.entry);
    return mode === "follow_up" ? "queued" : "prompted";
  } catch (error) {
    if (process.env.PIFORGE_DEBUG_BOARD === "1") {
      console.error("[auto-resume]", input.deliveredBy, error instanceof Error ? error.message : error);
    }
    return "skipped";
  }
}