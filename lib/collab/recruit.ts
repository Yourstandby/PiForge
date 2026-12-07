/**
 * 招募名额：两档独立配额，差额靠相加，不写魔法数。
 *
 *   seatSlots     固定席位（Coder / UI / QA / Ops），**不占招募名额** —— 它们是空位卡。
 *                 同名真实 Agent 接管后，那个 Agent 才占名额。
 *   recruitSlots  席位之外还能再派几个（默认 4）。
 *   perParent     = seatSlots + recruitSlots，本会话在跑的真实 Agent 上限。
 *   globalSlots   跨会话总额（默认 12：1 父 + 8 子留余量，不再卡在 9 的死边界）。
 *
 * 数值来自宿主设置（app/api/desktop-settings → lib/desktop-settings.ts），前端只负责
 * 读与展示 —— 上一版把 `{ perParent: 2, global: 9 }` 写死在 RecruitBar 里，等于
 * 后端改了策略前端永远不知道，而且 2 比席位表还少，一半席位永远接不了活。
 */
import type { CollabAgent } from "./model.ts";
import { TEAM_SEATS } from "./team.ts";

export const RECRUIT_DEFAULT = { recruitSlots: 4, globalSlots: 12 } as const;
export const RECRUIT_SLOTS_MIN = 1;
export const RECRUIT_SLOTS_MAX = 32;

export interface RecruitLimits {
  seatSlots: number;
  recruitSlots: number;
  perParent: number;
  globalSlots: number;
}

/** 真正被派出去的（不是占位卡、不是 fleet）。 */
export function realSubagents(agents: readonly CollabAgent[]): CollabAgent[] {
  return agents.filter((agent) => agent.seat === "subagent" && !agent.placeholder);
}

/** 其中还在跑的：只有这些占招募名额。 */
export function activeSubagents(agents: readonly CollabAgent[]): CollabAgent[] {
  return realSubagents(agents).filter((agent) => agent.state === "active");
}

const clampSlots = (value: unknown, fallback: number): number => {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(RECRUIT_SLOTS_MAX, Math.max(RECRUIT_SLOTS_MIN, value));
};

/** 设置里的原始值 → 实际生效的限额。缺项/非法值退回默认。 */
export function resolveRecruitLimits(
  settings?: { collabRecruitSlots?: number | null; collabGlobalSlots?: number | null } | null,
): RecruitLimits {
  const seatSlots = TEAM_SEATS.length;
  const recruitSlots = clampSlots(settings?.collabRecruitSlots ?? undefined, RECRUIT_DEFAULT.recruitSlots);
  return {
    seatSlots,
    recruitSlots,
    perParent: seatSlots + recruitSlots,
    globalSlots: clampSlots(settings?.collabGlobalSlots ?? undefined, RECRUIT_DEFAULT.globalSlots),
  };
}

/** 名额判断：先本会话，再全局。null = 可以派。 */
export function recruitBlocked(
  activeCount: number,
  limits: RecruitLimits,
): "limitParent" | "limitGlobal" | null {
  if (activeCount >= limits.perParent) return "limitParent";
  if (activeCount >= limits.globalSlots) return "limitGlobal";
  return null;
}
