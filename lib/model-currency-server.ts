import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CostCurrencyName } from "./model-currency.ts";
import { providerDefaultCurrency, resolveCostCurrency } from "./model-currency.ts";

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
      /* 没显式声明币种时，按 provider 默认（DeepSeek 官方按人民币报价）。 */
      const currency = declared ?? providerDefaultCurrency(providerKey);
      if (!currency) continue;
      const id = typeof model.id === "string" ? model.id.trim() : "";
      if (!id) continue;
      target[(providerKey + "/" + id).toLowerCase()] = currency === "CNY" ? "CNY" : "USD";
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
