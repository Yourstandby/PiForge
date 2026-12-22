/** Loop 档位：默认档保留 12/24 调用与 500k token 上限；复杂档放宽单轮限制。 */
export type LoopTier = "default" | "complex";

const STORAGE_KEY = "piforge.loop.tier";

export function parseLoopTier(raw: unknown): LoopTier {
  return raw === "complex" ? "complex" : "default";
}

export function getLoopTier(storage?: Pick<Storage, "getItem"> | null): LoopTier {
  const store = storage ?? (typeof window === "undefined" ? null : window.localStorage);
  if (!store) return "default";
  try {
    return parseLoopTier(store.getItem(STORAGE_KEY));
  } catch {
    return "default";
  }
}

export function setLoopTier(tier: LoopTier, storage?: Pick<Storage, "setItem"> | null): LoopTier {
  const store = storage ?? (typeof window === "undefined" ? null : window.localStorage);
  const next = parseLoopTier(tier);
  try {
    store?.setItem(STORAGE_KEY, next);
  } catch {
    // 隐私模式写不进去也不该影响按钮。
  }
  return next;
}

export function nextLoopTier(tier: LoopTier): LoopTier {
  return tier === "complex" ? "default" : "complex";
}

/** 复杂档附加在 loop prompt 末尾的指令；默认档返回空串（行为一字不变）。 */
export function loopTierDirective(tier: LoopTier): string {
  if (tier !== "complex") return "";
  return [
    "运行档位：复杂档（用户已切到复杂档）。",
    "调 loop_run 时传 tier: \"complex\"（宿主会强制放宽预算：tokenCap 5,000,000、preference quality_first），不设 timeBudgetMs；",
    "每轮工具调用上限不适用（可放宽到 120 次），但一次只碰一个方向、仍要 commit + metric 验收。",
  ].join("\n");
}
