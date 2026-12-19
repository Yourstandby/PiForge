/**
 * 模型计价币种默认值。
 *
 * pi 的 usage.cost.* 是裸数字，币种只存在于模型定义的 cost.currency 里。
 * 内置/同步目录默认按 USD 报价，但 DeepSeek 官方按人民币计价 —— 目录里的
 * 0.3 / 1.2 / 0.006 是 ¥/百万 tokens，余额与账单也是 CNY。少了这层兜底，
 * 前端会把人民币金额再乘一次汇率（显示贵 ~7 倍）。
 */
export type CostCurrencyName = "USD" | "CNY";

/** provider（小写）→ 默认币种；模型显式写了 cost.currency 时以显式为准。 */
const PROVIDER_DEFAULT_CURRENCY: Record<string, CostCurrencyName> = {
  deepseek: "CNY",
};

export function providerDefaultCurrency(provider?: string | null): CostCurrencyName | null {
  const key = (provider ?? "").trim().toLowerCase();
  return key ? (PROVIDER_DEFAULT_CURRENCY[key] ?? null) : null;
}

/** 一条 usage 的计价币种：显式声明 > provider 默认 > USD。 */
export function resolveCostCurrency(provider?: string | null, declared?: unknown): CostCurrencyName {
  const raw = typeof declared === "string" ? declared.trim().toUpperCase() : "";
  if (raw === "CNY") return "CNY";
  if (raw === "USD") return "USD";
  return providerDefaultCurrency(provider) ?? "USD";
}
