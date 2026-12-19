import test from "node:test";
import assert from "node:assert/strict";
import { resolveCostCurrency } from "./model-currency.ts";

test("计价币种：显式声明 > provider 默认 > USD", () => {
  assert.equal(resolveCostCurrency("deepseek", undefined), "CNY");
  assert.equal(resolveCostCurrency("openai", undefined), "USD");
  assert.equal(resolveCostCurrency("deepseek", "USD"), "USD");
  assert.equal(resolveCostCurrency("openai", "cny"), "CNY");
});
