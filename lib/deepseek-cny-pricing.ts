import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * DeepSeek 人民币计价适配。
 *
 * pi 内置目录（@earendil-works/pi-ai/dist/providers/data/deepseek.json）只给 USD 报价，
 * 而 DeepSeek 实际按人民币结算、官方人民币价是整数报价（非 USD×汇率）。
 * 这里写入官方人民币高峰单价，空闲时段五折由 applyDeepseekTimeDiscount 按消息时间套用。
 * 在创建 runtime 时写入 models.json（用户自定义模型文件，不会被目录同步覆盖），
 * pi 的 calculateCost 就会直接用 CNY 数字入账，不再依赖汇率换算。
 * shortcut: 空闲时段只按「周一至周五 9-12/14-18 以外」判定，官方节假日表未接入，需要时再补。
 */

export const DEEPSEEK_CNY_MODELS = [
  {
    id: "deepseek-flash",
    name: "DeepSeek V4.1 Flash",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    provider: "deepseek",
    reasoning: true,
    thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
    input: ["text", "image"],
    cost: { input: 2, output: 8, cacheRead: 0.04, cacheWrite: 0, currency: "CNY" },
    contextWindow: 1000000,
    maxTokens: 384000,
    compat: {
      supportsStore: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
      supportsStrictMode: true,
      supportsMidConvoSystemMessages: true,
    },
    inputLimits: {
      images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 } },
    },
    type: "chat",
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    provider: "deepseek",
    reasoning: true,
    input: ["text"],
    cost: { input: 9, output: 27, cacheRead: 0.3, cacheWrite: 0, currency: "CNY" },
    contextWindow: 1000000,
    maxTokens: 384000,
    compat: {
      supportsStore: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
      supportsStrictMode: true,
    },
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
    type: "chat",
  },
];

/** pi 内置目录里的 USD 单价：命中说明是未适配的内置价，可以安全迁移。 */
const USD_CATALOG_COST: Record<string, { input: number; output: number; cacheRead: number }> = {
  "deepseek-flash": { input: 0.3, output: 1.2, cacheRead: 0.006 },
  "deepseek-v4-pro": { input: 1.32, output: 3.96, cacheRead: 0.044 },
};

/** 旧版按 USD×7.1 折算出的 CNY 价：识别后迁移到官方价，不当作自定义价。 */
const LEGACY_CNY_COST: Record<string, { input: number; output: number; cacheRead: number }> = {
  "deepseek-flash": { input: 2.13, output: 8.52, cacheRead: 0.043 },
  "deepseek-v4-pro": { input: 9.37, output: 28.12, cacheRead: 0.312 },
};

/**
 * 确保 agentDir/models.json 里 DeepSeek 模型按人民币价计价。
 * 幂等；用户自己改过的非目录价不会被覆盖。
 */
/** DeepSeek 官方时段折扣系数（北京时间）：高峰（周一至周五 9-12 / 14-18）原价，其余空闲时段五折。 */
export function deepseekOffPeakFactor(at: number): number {
  const bj = new Date(at + 8 * 60 * 60 * 1000);
  const day = bj.getUTCDay();
  const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  const peak =
    day >= 1 && day <= 5 && ((minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60));
  return peak ? 1 : 0.5;
}

type CostMessage = {
  role?: string;
  provider?: string;
  model?: string;
  timestamp?: number;
  usage?: { cost?: Record<string, number> & { offPeakFactor?: number } };
};

/** 按消息时间给 DeepSeek assistant 的 usage.cost 套时段折扣。已调过 / 非 DeepSeek / 高峰原价返回 null。 */
export function applyDeepseekTimeDiscount<T extends CostMessage>(message: T, fallbackNow = Date.now()): T | null {
  if (message.role !== "assistant" || message.provider !== "deepseek") return null;
  const cost = message.usage?.cost;
  if (!cost || typeof cost.total !== "number" || cost.total <= 0 || typeof cost.offPeakFactor === "number") return null;
  const factor = deepseekOffPeakFactor(message.timestamp ?? fallbackNow);
  if (factor === 1) return null;
  const nextCost: Record<string, number> = { ...cost, offPeakFactor: factor };
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
    const value = cost[key];
    if (typeof value === "number") nextCost[key] = value * factor;
  }
  return { ...message, usage: { ...message.usage, cost: nextCost } };
}

export function ensureDeepseekCnyPricing(agentDir: string): boolean {
  const file = join(agentDir, "models.json");
  let data: Record<string, unknown>;
  try {
    data = existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)
      : { providers: {} };
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const providers =
    data.providers && typeof data.providers === "object"
      ? (data.providers as Record<string, unknown>)
      : ((data.providers = {}) as Record<string, unknown>);
  const existing = providers.deepseek as { models?: Array<Record<string, unknown>> } | undefined;
  const models = Array.isArray(existing?.models) ? [...existing.models] : [];
  const byId = new Map(models.map((m) => [String(m.id), { ...m }]));
  let changed = false;
  for (const canon of DEEPSEEK_CNY_MODELS) {
    const cur = byId.get(canon.id);
    if (!cur) {
      byId.set(canon.id, { ...canon });
      changed = true;
      continue;
    }
    const curCost = (cur.cost ?? {}) as Record<string, unknown>;
    const usd = USD_CATALOG_COST[canon.id];
    const matchesUsd =
      !!usd &&
      curCost.input === usd.input &&
      curCost.output === usd.output &&
      curCost.cacheRead === usd.cacheRead;
    const legacy = LEGACY_CNY_COST[canon.id];
    const matchesLegacy =
      !!legacy &&
      curCost.currency === "CNY" &&
      curCost.input === legacy.input &&
      curCost.output === legacy.output &&
      curCost.cacheRead === legacy.cacheRead;
    const alreadyCny =
      curCost.currency === "CNY" &&
      curCost.input === canon.cost.input &&
      curCost.output === canon.cost.output &&
      curCost.cacheRead === canon.cost.cacheRead;
    if (alreadyCny) continue; // 已是官方 CNY 价，幂等
    if (!matchesUsd && !matchesLegacy) continue; // 用户自定义价，尊重
    byId.set(canon.id, { ...canon });
    changed = true;
  }
  if (!changed) return false;
  const ordered = models.map((m) => byId.get(String(m.id)) ?? m);
  for (const canon of DEEPSEEK_CNY_MODELS) {
    if (!ordered.some((m) => m.id === canon.id)) ordered.push(byId.get(canon.id)!);
  }
  providers.deepseek = { ...(existing && typeof existing === "object" ? existing : {}), models: ordered };
  try {
    if (existsSync(file)) copyFileSync(file, file + ".bak-deepseek-cny");
    writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  } catch {
    return false;
  }
  return true;
}
