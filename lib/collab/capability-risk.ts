/**
 * 能力授权分级：哪些要过 Gate，哪些可以直接授。
 *
 * 判据不是“谁申请的”（主 Agent 自己申请也一样），而是**它能不能改变外部世界**：
 *   - 只读类（skill、filesystem 读）改了最多是本地文件，人能看回来，直接授；
 *   - 有对外副作用的（github 写、postgres、联网）等于临时开了一条通道，
 *     事后没人能回答“这个会话当时到底拿到了什么”— 那正是
 *     authorization-ledger.ts 开头想解决的问题，所以让 Gate 先点头。
 *
 * 为什么用白名单而不是黑名单：新装的 MCP 名字是未知的，未知默认按“有风险”处理
 * 才安全；黑名单会把所有没见过的都放过去。
 */

/** 只读、无对外副作用的能力：不需要 Gate。 */
const SAFE_SKILLS: ReadonlySet<string> = new Set(["ts-refactor", "git-flow", "playwright"]);

/**
 * 只读的 MCP：能读到本地或工作区内的东西，但不主动往外写。
 *
 * filesystem 也在这里 —— 它的写权限由 host 的路径策略把关，不在这一层重复判断
 * （两处都判会出现“这层说可以、那层说不行”的分裂）。
 */
const SAFE_MCP: ReadonlySet<string> = new Set(["filesystem"]);

export interface CapabilityRisk {
  /** true = 需要 Gate 放行才能生效。 */
  gated: boolean;
  /** 给人看的原因（灰点 hover 时显示）。 */
  reason?: string;
}

/** 判断一条能力要不要过 Gate。未知名字一律按需要 Gate 处理。 */
export function capabilityRisk(kind: "skill" | "mcp", id: string): CapabilityRisk {
  const name = id.trim().toLowerCase();
  if (!name) return { gated: true, reason: "empty capability id" };
  const safe = kind === "skill" ? SAFE_SKILLS : SAFE_MCP;
  if (safe.has(name)) return { gated: false };
  return {
    gated: true,
    reason:
      kind === "skill"
        ? "skill " + id + " 可能改变工作区之外的东西，需要 Gate 放行"
        : "MCP " + id + " 会打开一条对外通道，需要 Gate 放行",
  };
}

/** 一批能力里有没有需要 Gate 的（面板据此决定是否提示）。 */
export function anyGated(caps: readonly { kind: "skill" | "mcp"; id: string }[]): boolean {
  return caps.some((cap) => capabilityRisk(cap.kind, cap.id).gated);
}
