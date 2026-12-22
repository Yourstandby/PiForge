import test from "node:test";
import assert from "node:assert/strict";
import { resolveCostCurrency } from "./model-currency.ts";
import { collectModelCurrencies, missingCostCurrencyModels, resolveModelCostCurrency } from "./model-currency-server.ts";

test("计价币种：显式声明 > USD", () => {
  assert.equal(resolveCostCurrency("deepseek", undefined), "USD");
  assert.equal(resolveCostCurrency("openai", undefined), "USD");
  assert.equal(resolveCostCurrency("deepseek", "USD"), "USD");
  assert.equal(resolveCostCurrency("openai", "cny"), "CNY");
});

test("模型目录声明的币种优先于 provider 默认", () => {
  const map: Record<string, "USD" | "CNY"> = {};
  collectModelCurrencies(map, {
    providers: {
      custom: { models: [{ id: "glm-4", cost: { currency: "CNY" } }] },
      other: { models: [{ id: "m1" }] },
      deepseek: { models: [{ id: "deepseek-flash" }] },
    },
  });
  assert.equal(map["custom/glm-4"], "CNY");
  assert.equal(map["other/m1"], undefined);
  assert.equal(map["deepseek/deepseek-flash"], undefined);
  assert.equal(resolveModelCostCurrency("custom", "glm-4", undefined, map), "CNY");
  assert.equal(resolveModelCostCurrency("custom", "glm-4", "USD", map), "USD");
  assert.equal(resolveModelCostCurrency("deepseek", "deepseek-flash", undefined, map), "USD");
});

test("有 cost 必须有显式币种", () => {
  assert.deepEqual(
    missingCostCurrencyModels({
      providers: {
        a: { models: [{ id: "m1", cost: { input: 1 } }] },
        b: { models: [{ id: "m2", cost: { input: 1, currency: "CNY" } }, { id: "m3" }] },
      },
    }),
    ["a/m1"],
  );
  assert.deepEqual(missingCostCurrencyModels({ providers: {} }), []);
});
