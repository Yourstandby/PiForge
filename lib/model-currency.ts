/**
 * 模型计价币种默认值。
 *
 * pi 的 usage.cost.* 是裸数字，币种只存在于模型定义的 cost.currency 里。
 * pi 内置/同步目录（含 DeepSeek）统一按 USD 报价，所以没显式声明时一律按
 * USD 解释；按人民币填价的自定义模型必须写 cost.currency="CNY"，否则中文
 * 界面会把它当 USD 再乘汇率（显示贵 ~7 倍）。
 */
export type CostCurrencyName = "USD" | "CNY";

/** 一条 usage 的计价币种：显式声明 > USD。 */
export function resolveCostCurrency(_provider?: string | null, declared?: unknown): CostCurrencyName {
  const raw = typeof declared === "string" ? declared.trim().toUpperCase() : "";
  if (raw === "CNY") return "CNY";
  return "USD";
}
