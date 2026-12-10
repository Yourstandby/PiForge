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

/**
 * 尝试唤醒主 Agent。返回做了什么，便于日志与测试：
 *   prompted = 开了一轮新 turn；queued = 它正在跑，排进 follow-up；skipped = 按规则不动。
 */
export async function maybeAutoResume(
  input: AutoResumeInput,
): Promise<"prompted" | "queued" | "skipped"> {
  const now = input.now ?? Date.now();
  if (!autoResumeEnabled()) return "skipped";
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