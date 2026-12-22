import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CostCurrencyName } from "./model-currency.ts";
import { resolveCostCurrency } from "./model-currency.ts";

type CatalogProvider = {
  models?: Array<{ id?: string; cost?: { currency?: unknown } }>;
};

/** 把 models.json / models-store.json 的模型币种摊平成 "provider/model" → 币种。 */
export function collectModelCurrencies(
  target: Record<string, CostCurrencyName>,
  data: unknown,
): void {
  if (!data || typeof data !== "object") return;
  const root = data as { providers?: Record<string, CatalogProvider> } & Record<string, CatalogProvider>;
  const providers = root.providers && typeof root.providers === "object" ? root.providers : root;
  if (!providers || typeof providers !== "object") return;
  for (const [providerKey, provider] of Object.entries(providers)) {
    const models = provider?.models;
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      const raw = model?.cost?.currency;
      const declared = typeof raw === "string" && raw.trim() ? raw.trim().toUpperCase() : null;
      /* 只有显式声明 cost.currency 的模型才进表，其余按 USD 兜底。 */
      if (!declared) continue;
      const id = typeof model.id === "string" ? model.id.trim() : "";
      if (!id) continue;
      target[(providerKey + "/" + id).toLowerCase()] = declared === "CNY" ? "CNY" : "USD";
    }
  }
}

interface CurrencyMapCache {
  key: string;
  map: Record<string, CostCurrencyName>;
}

const cacheRef = globalThis as typeof globalThis & {
  __piforgeModelCurrencyMap?: CurrencyMapCache;
};

/** 读用户模型目录里的计价币种表（按文件 stat 缓存，目录变动自动刷新）。 */
export function loadModelCurrencies(agentDir: string): Record<string, CostCurrencyName> {
  const files = [join(agentDir, "models.json"), join(agentDir, "models-store.json")];
  const key = files
    .map((file) => {
      try {
        const stat = statSync(file);
        return file + ":" + stat.mtimeMs + ":" + stat.size;
      } catch {
        return file + ":-";
      }
    })
    .join("|");
  if (cacheRef.__piforgeModelCurrencyMap?.key === key) return cacheRef.__piforgeModelCurrencyMap.map;
  const map: Record<string, CostCurrencyName> = {};
  for (const file of files) {
    try {
      collectModelCurrencies(map, JSON.parse(readFileSync(file, "utf8")));
    } catch {
      /* 文件缺失/坏掉就当没有声明，退回 provider 默认与 USD */
    }
  }
  cacheRef.__piforgeModelCurrencyMap = { key, map };
  return map;
}

/**
 * 找出有 cost 却没有合法 currency 的模型（"provider/model" 列表）。
 * 保存模型配置时用它把币种拦在上游，避免人民币报价被默认按 USD 折算。
 */
export function missingCostCurrencyModels(data: unknown): string[] {
  const missing: string[] = [];
  const root = (data && typeof data === "object" ? data : {}) as { providers?: unknown };
  const providers = root.providers;
  if (!providers || typeof providers !== "object") return missing;
  for (const [providerName, provider] of Object.entries(providers as Record<string, unknown>)) {
    const models = (provider as { models?: unknown } | null)?.models;
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      const row = model as { id?: unknown; cost?: unknown } | null;
      if (!row || typeof row !== "object" || !row.cost || typeof row.cost !== "object") continue;
      const declared = (row.cost as { currency?: unknown }).currency;
      const raw = typeof declared === "string" ? declared.trim().toUpperCase() : "";
      if (raw !== "USD" && raw !== "CNY") {
        missing.push(providerName + "/" + String(row.id ?? "?"));
      }
    }
  }
  return missing;
}

/** 计价币种：usage 显式声明 > 模型目录声明 > provider 默认 > USD。 */
export function resolveModelCostCurrency(
  provider: string | null | undefined,
  model: string | null | undefined,
  declared: unknown,
  modelCurrencies?: Record<string, CostCurrencyName> | null,
): CostCurrencyName {
  const raw = typeof declared === "string" ? declared.trim().toUpperCase() : "";
  if (raw === "CNY") return "CNY";
  if (raw === "USD") return "USD";
  const key = (provider ?? "").trim().toLowerCase() + "/" + (model ?? "").trim().toLowerCase();
  const fromModel = key !== "/" ? modelCurrencies?.[key] : undefined;
  if (fromModel) return fromModel;
  return resolveCostCurrency(provider, declared);
}
