/**
 * 派活兜底留痕 —— B 方案：A 主闸（delegate-gate.ts）可以被绕过、也可能根本没开，
 * 但「这轮跨了目录、却没人派活」这个事实应该在板上留一笔。
 *
 * 和 A 闸的分工：
 *   A 闸（delegateVerdict）在**工具执行前**拦；拦得住就没有这轮改动。
 *   B 留痕（soloAudit）在**一轮结束时**看事实；拦不住的（闸关了 / 走了别的落盘路径 /
 *   用户自己改的）也要能被事后核。
 *
 * 纪律同 A 闸：纯函数，不读盘、不跑 git、不看时间、不发板请求 —— 只回答
 * 「该不该写这条留痕、写什么、挂哪些 refs」，写板由调用方负责。
 */

import { touchedRoots } from "./delegate-gate.ts";

/** 一轮结束时的事实：改了哪些文件、板上有没有过派活、有没有 solo 声明。 */
export interface RoundFacts {
  touched: readonly string[];
  /** 板上这一轮是否出现过 assign:<seat> 或 fleet/orchestrator 派活。 */
  delegated: boolean;
  /** 板上这一轮的 solo:<理由> 声明（可多条，取最后一条）。 */
  soloReasons?: readonly string[];
}

export interface SoloAudit {
  /** 该不该写这条留痕。 */
  needed: boolean;
  /** 留痕正文（写板用）；不需要时为空串。 */
  text: string;
  /** 写板时挂的 refs；不需要时为空数组。 */
  refs: string[];
}

/** 默认「跨两处顶层目录才算该拆」。 */
const DEFAULT_MIN_ROOTS = 2;

/** 留痕挂的 refs：一眼能分开「审计留下的」和「人自己声明的」。 */
const AUDIT_REF = "solo:audit";
const DECLARED_REF = "solo:declared";

const NOT_NEEDED: SoloAudit = { needed: false, text: "", refs: [] };

/**
 * 取最后一条 solo 声明：**空白不算声明**（与 A 闸 `soloReason?.trim()` 同一口径，
 * 否则写一个空格就能消掉留痕）。
 */
function lastSoloReason(reasons: readonly string[] | undefined): string | null {
  if (!reasons || reasons.length === 0) return null;
  const last = reasons[reasons.length - 1] ?? "";
  return last.trim() ? last.trim() : null;
}

export function soloAudit(facts: RoundFacts, options?: { minRoots?: number }): SoloAudit {
  // ① 真派过活：这轮本来就不是一个人干的，不用留痕。
  if (facts.delegated) return { ...NOT_NEEDED, refs: [] };

  // ② 人已经解释过了：不重复吵，但把"人解释过"这件事留在 refs 里，方便事后区分
  //    「解释过的跨目录」和「压根没人管的跨目录」。
  const declared = lastSoloReason(facts.soloReasons);
  if (declared) return { needed: false, text: "", refs: [DECLARED_REF] };

  // ③ 只在一处顶层目录里改：按 A 闸同一判据，本来就不该拆。
  const roots = touchedRoots(facts.touched);
  const minRoots = options?.minRoots ?? DEFAULT_MIN_ROOTS;
  if (roots.length < minRoots) return { ...NOT_NEEDED, refs: [] };

  // ④ 跨目录 + 没派活 + 没声明：记一笔。
  return {
    needed: true,
    text: `这轮改了 ${roots.length} 个顶层目录（${roots.join(" / ")}），没有派活也没有 solo 声明 —— 记一笔，方便事后核。`,
    refs: [AUDIT_REF],
  };
}
