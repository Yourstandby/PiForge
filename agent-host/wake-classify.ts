/**
 * 监督唤醒分类器 —— 「这一声该不该叫醒模型」只在这里判一次。
 *
 * 借来的设计：firstmate 的零 token 监督器（bin/fm-watch.sh）把 wake 分成
 * signal / stale / check / heartbeat 四类，**默认吸收**良性唤醒，只有真正需要
 * 主 Agent 动作时才排队退出。这样做的收益是双向的：既不漏（负证据一律上报），
 * 也不吵（正面证据 + 与目标无关的重复一律吞掉）。
 *
 * 为什么必须有这一层：PiForge 原来的路径要么「什么都不叫」（watchdog 只写通知，
 * 从不进对话），要么「一律叫」（auto-resume 见到交付就唤醒）。中间那层仲裁缺席时，
 * 代价是两头：长任务被误判成僵死、同一件事被反复唤醒。判据写死在这里，两处共用：
 *   1. agent-host/auto-resume.ts    —— 同一交付不许二次唤醒（指纹去重）；
 *   2. agent-host/turnend-guard.ts  —— 带活停手时该不该续一轮。
 *
 * 判据顺序不能随便动，理由写在 classifyWake 里。
 */

export const WAKE_KINDS = ["signal", "stale", "check", "heartbeat"] as const;
export type WakeKind = (typeof WAKE_KINDS)[number];

/** 一次唤醒的证据。字段少是刻意的：判据只能看这些，不许中途再去摸别处状态。 */
export interface WakeEvidence {
  kind: WakeKind;
  /**
   * 指纹：同一件事重复出现必须给同一个值（状态行 hash / 交付记录 seq / 检查 id）。
   * 指纹是「去重」的唯一依据 —— 没有指纹的唤醒默认每次上报。
   */
  fingerprint?: string;
  /** 有正面执行证据：工具仍在跑、最近一次成功活动、crew 明确在干活。 */
  positiveExecution?: boolean;
  /** 单个工具已经超过它自己的阈值（firstmate 的 blockedTool）。 */
  blockedTool?: boolean;
  /** worker 自己声明的等待截止（epoch ms）。未到期 = 它说过在等，不该催。 */
  declaredWaitUntil?: number | null;
  /** 这次唤醒与目标相关：终态、需要拍板、检查红灯。相关的一律上报。 */
  goalRelevant?: boolean;
}

export type WakeAction = "surface" | "absorb";

export interface WakeDecision {
  action: WakeAction;
  /** 带 `signal:`/`stale:` 前缀的一行原因，可直接进日志、也解释得清为什么没叫。 */
  reason: string;
  /** 吸收类别（provably-working / declared-wait / duplicate / no-change），便于统计。 */
  absorbedBy?: string;
}

export interface ClassifyContext {
  now: number;
  /** 同一指纹此前已经上报过 —— 重复的那一声只是吵。 */
  surfacedBefore?: boolean;
  /** 同一个指纹被吸收多少次之后必须升级上报（防「永远在跑」的僵尸任务）。 */
  wedgeLimit?: number;
  /** 该指纹此前已被吸收的次数。 */
  absorbedBefore?: number;
}

/** 缺省 wedge 上限：吸收 6 次（配 30s 一拍约 3 分钟）必须上报一次。 */
export const DEFAULT_WEDGE_LIMIT = 6;

function reasonFor(kind: WakeKind, text: string): string {
  return kind + ": " + text;
}

/**
 * 判一次唤醒。
 *
 * 顺序即优先级：
 *   1. worker 自己声明的等待未到期  → absorb（它说过在等，催它就是打断）；
 *   2. 单个工具已超自己的阈值        → surface（硬证据，比任何自述都可信）；
 *   3. 与目标相关（终态/待拍板/红检查）→ surface（这类永远不吞）；
 *   4. heartbeat 无变化             → absorb（没变化的巡检不是进展）；
 *   5. 有正面执行证据且不相关       → absorb，但累计到 wedgeLimit 必须上报；
 *   6. 其余                        → surface（**没有正面证据就必须叫人**：
 *      宁可多叫一次，也不能让一个停机/卡死的 crew 被静默吞掉）。
 */
export function classifyWake(evidence: WakeEvidence, ctx: ClassifyContext): WakeDecision {
  const { now } = ctx;
  const wedgeLimit = ctx.wedgeLimit ?? DEFAULT_WEDGE_LIMIT;

  const waitUntil = evidence.declaredWaitUntil;
  if (typeof waitUntil === "number" && waitUntil > now) {
    const left = Math.max(1, Math.round((waitUntil - now) / 1000));
    return {
      action: "absorb",
      absorbedBy: "declared-wait",
      reason: reasonFor(evidence.kind, "声明等待中，还剩 " + left + "s（" + (evidence.fingerprint ?? "no-fingerprint") + "）"),
    };
  }

  if (ctx.surfacedBefore === true && evidence.fingerprint) {
    return {
      action: "absorb",
      absorbedBy: "duplicate",
      reason: reasonFor(evidence.kind, "同一指纹已经上报过，重复唤醒不再打扰"),
    };
  }

  if (evidence.blockedTool === true) {
    return { action: "surface", reason: reasonFor(evidence.kind, "单个工具已超过自身阈值") };
  }

  if (evidence.goalRelevant === true) {
    return { action: "surface", reason: reasonFor(evidence.kind, "与目标相关（终态/待拍板/检查红灯）") };
  }

  if (evidence.kind === "heartbeat") {
    return { action: "absorb", absorbedBy: "no-change", reason: reasonFor("heartbeat", "巡检无变化") };
  }

  if (evidence.positiveExecution === true) {
    const absorbed = ctx.absorbedBefore ?? 0;
    if (absorbed >= wedgeLimit) {
      return {
        action: "surface",
        reason: reasonFor(evidence.kind, "仍在执行但已吸收 " + absorbed + " 次（escalation " + (absorbed + 1) + "，需要深看）"),
      };
    }
    return {
      action: "absorb",
      absorbedBy: "provably-working",
      reason: reasonFor(evidence.kind, "有正面执行证据，吸收第 " + (absorbed + 1) + " 次"),
    };
  }

  return { action: "surface", reason: reasonFor(evidence.kind, "无正面执行证据") };
}

interface LedgerEntry {
  fingerprint: string;
  absorbed: number;
  surfacedAt: number | null;
  lastAt: number;
}

/**
 * 吸收账本：记住「这个指纹已经吸收过几次」，wedge 升级靠它。
 *
 * 纯内存、有上限、串行（Host 单进程单线程，不需要锁）。进程重启后清空是刻意取舍：
 * 重启后第一条唤醒必须可信，不能让上一轮会话积累的吸收数把这一轮的新问题吞掉。
 */
export class WakeLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly limit: number;
  private readonly wedgeLimit: number;

  constructor(options: { limit?: number; wedgeLimit?: number } = {}) {
    this.limit = options.limit ?? 256;
    this.wedgeLimit = options.wedgeLimit ?? DEFAULT_WEDGE_LIMIT;
  }

  /** 该指纹此前被吸收的次数（surface 过的清零）。 */
  absorbedCount(fingerprint: string): number {
    return this.entries.get(fingerprint)?.absorbed ?? 0;
  }

  /** 判一次：同样的判据 + 账本里的历史。 */
  classify(evidence: WakeEvidence, now: number): WakeDecision {
    const fingerprint = evidence.fingerprint;
    const decision = classifyWake(evidence, {
      now,
      wedgeLimit: this.wedgeLimit,
      absorbedBefore: fingerprint ? this.absorbedCount(fingerprint) : 0,
      surfacedBefore: fingerprint ? (this.entries.get(fingerprint)?.surfacedAt ?? null) !== null : false,
    });
    if (fingerprint) this.record(fingerprint, decision, now);
    return decision;
  }

  private record(fingerprint: string, decision: WakeDecision, now: number): void {
    const existing = this.entries.get(fingerprint);
    if (decision.action === "absorb") {
      const next: LedgerEntry = existing ?? { fingerprint, absorbed: 0, surfacedAt: null, lastAt: now };
      next.absorbed += 1;
      next.lastAt = now;
      this.entries.set(fingerprint, next);
    } else {
      /* 上报过就不再吸收同一个指纹：它已经被看见了，重复上报只是吵。 */
      this.entries.set(fingerprint, { fingerprint, absorbed: 0, surfacedAt: now, lastAt: now });
    }
    if (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }

  reset(): void {
    this.entries.clear();
  }
}

/** 进程级账本：auto-resume 与 turn-end guard 共用一份，避免各自数各自的。 */
export const supervisionWakeLedger = new WakeLedger();
