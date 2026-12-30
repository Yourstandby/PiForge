/** Loop 档位：默认档保留 12/24 调用与 500k token 上限；复杂档放宽单轮限制。 */
export type LoopTier = "default" | "complex";

const STORAGE_KEY = "piforge.loop.tier";

type TierStorage = Pick<Storage, "getItem" | "setItem">;

/** 不直接引用 window：agent-host / electron 的 tsconfig 没有 DOM lib。 */
function defaultStorage(): TierStorage | null {
  return (globalThis as { localStorage?: TierStorage }).localStorage ?? null;
}

export function parseLoopTier(raw: unknown): LoopTier {
  return raw === "complex" ? "complex" : "default";
}

export function getLoopTier(storage?: Pick<Storage, "getItem"> | null): LoopTier {
  const store = storage ?? defaultStorage();
  if (!store) return "default";
  try {
    return parseLoopTier(store.getItem(STORAGE_KEY));
  } catch {
    return "default";
  }
}

export function setLoopTier(tier: LoopTier, storage?: Pick<Storage, "setItem"> | null): LoopTier {
  const store = storage ?? defaultStorage();
  const next = parseLoopTier(tier);
  try {
    store?.setItem(STORAGE_KEY, next);
  } catch {
    // 隐私模式写不进去也不该影响按钮。
  }
  return next;
}

/** 新对话草稿档位键；旧全局键 piforge.loop.tier 不再读取 —— 它曾让每个新对话继承复杂档。 */
const DRAFT_KEY = STORAGE_KEY + ".draft";

function scopedKey(sessionId?: string | null): string {
  return sessionId ? STORAGE_KEY + "." + sessionId : DRAFT_KEY;
}

/** 按会话读档位：已有会话只读自己的键；新对话只读草稿键，缺省 default。 */
export function getLoopTierFor(sessionId?: string | null, storage?: Pick<Storage, "getItem"> | null): LoopTier {
  const store = storage ?? defaultStorage();
  if (!store) return "default";
  try {
    return parseLoopTier(store.getItem(scopedKey(sessionId)));
  } catch {
    return "default";
  }
}

export function setLoopTierFor(tier: LoopTier, sessionId?: string | null, storage?: Pick<Storage, "setItem"> | null): LoopTier {
  const store = storage ?? defaultStorage();
  const next = parseLoopTier(tier);
  try {
    store?.setItem(scopedKey(sessionId), next);
  } catch {
    // 写不进去不影响按钮。
  }
  return next;
}

/** 新对话拿到真实 sessionId 后调用：把草稿档位落到该会话并清空草稿，下个新对话不再继承。 */
export function adoptDraftLoopTier(
  sessionId: string,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): void {
  const store = storage ?? defaultStorage();
  if (!store) return;
  try {
    const draft = parseLoopTier(store.getItem(DRAFT_KEY));
    if (draft === "complex") store.setItem(scopedKey(sessionId), draft);
    store.setItem(DRAFT_KEY, "default");
  } catch {
    // 写不进去不影响发送。
  }
}

/** 自动判档：条目多/篇幅长/大改造关键词视为复杂任务。 */
export function suggestLoopTier(goal: string): LoopTier {
  const text = goal.trim();
  if (!text) return "default";
  const items = text.split(/[\n\r]+|\s*[;；]\s*|\s*。\s*/).filter((line) => line.trim().length > 0);
  if (items.length >= 4 || text.length >= 400) return "complex";
  if (/(重构|迁移|跨模块|全量|refactor|migrat)/i.test(text)) return "complex";
  return "default";
}

/** 生效档位：手动选复杂 或 自动判定复杂 → complex。 */
export function effectiveLoopTier(goal: string, stored: LoopTier): LoopTier {
  return stored === "complex" || suggestLoopTier(goal) === "complex" ? "complex" : "default";
}

export function nextLoopTier(tier: LoopTier): LoopTier {
  return tier === "complex" ? "default" : "complex";
}

/** 两档对应的限额摘要（UI 显示用）：调用 soft/hard 与 tokenCap。 */
export function loopTierLimits(tier: LoopTier): { soft: number; hard: number; tokenCap: number } {
  return tier === "complex"
    ? { soft: 0, hard: 0, tokenCap: 5_000_000 }
    : { soft: 12, hard: 24, tokenCap: 500_000 };
}

export function loopTierLimitText(tier: LoopTier): string {
  const limits = loopTierLimits(tier);
  return tier === "complex"
    ? `调用不限 · ≤${limits.tokenCap} tokens`
    : `${limits.soft}/${limits.hard} 调用 · ≤${limits.tokenCap} tokens`;
}

/** 复杂档附加在 loop prompt 末尾的指令；默认档返回空串（行为一字不变）。 */
export function loopTierDirective(tier: LoopTier): string {
  if (tier !== "complex") return "";
  return [
    "运行档位：复杂（用户已切到该档）。",
    "调 loop_run 时传 tier: \"complex\"（宿主会强制放宽预算：tokenCap 5,000,000、preference quality_first），不设 timeBudgetMs；",
    "本轮单轮工具调用上限已放宽到 120 次，但一次只碰一个方向、仍要 commit + metric 验收。",
  ].join("\n");
}

/**
 * 宿主进程内会话档位：普通对话的 prompt 命令带 tier 时由 rpc-manager 写入，
 * tool-guard 在 before_agent_start 读取，决定本轮预算并注入复杂档指令。
 */
const activeTiers = new Map<string, LoopTier>();

export function setActiveLoopTier(sessionId: string | null | undefined, tier: LoopTier): void {
  if (!sessionId) return;
  if (parseLoopTier(tier) === "complex") activeTiers.set(sessionId, "complex");
  else activeTiers.delete(sessionId);
}

export function getActiveLoopTier(sessionId?: string | null): LoopTier {
  return (sessionId ? activeTiers.get(sessionId) : undefined) ?? "default";
}
