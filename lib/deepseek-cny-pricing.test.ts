import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDeepseekCnyPricing } from "./deepseek-cny-pricing.ts";

test("ensureDeepseekCnyPricing 补上 DeepSeek CNY 模型、保留其他 provider、幂等", () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-ds-"));
  try {
    const file = join(dir, "models.json");
    writeFileSync(
      file,
      JSON.stringify({
        providers: {
          ICDeepSeek: { baseUrl: "https://x", api: "openai-completions", models: [{ id: "m1" }] },
          deepseek: {
            models: [
              { id: "deepseek-flash", cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 } },
            ],
          },
        },
      }),
    );

    assert.equal(ensureDeepseekCnyPricing(dir), true);
    const out = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(out.providers.ICDeepSeek.models.map((m: { id: string }) => m.id), ["m1"]);
    const flash = out.providers.deepseek.models.find((m: { id: string }) => m.id === "deepseek-flash");
    assert.equal(flash.cost.currency, "CNY");
    assert.equal(flash.cost.input, 2);
    assert.equal(flash.cost.output, 8);
    assert.equal(flash.cost.cacheRead, 0.04);
    const pro = out.providers.deepseek.models.find((m: { id: string }) => m.id === "deepseek-v4-pro");
    assert.equal(pro.cost.currency, "CNY");
    assert.equal(pro.cost.input, 9);
    assert.equal(pro.cost.output, 27);
    assert.equal(pro.cost.cacheRead, 0.3);
    assert.ok(existsSync(file + ".bak-deepseek-cny"));

    const before = readFileSync(file, "utf8");
    assert.equal(ensureDeepseekCnyPricing(dir), false, "已适配后不再改写");
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("旧版 USD×7.1 折算价迁移到官方 CNY 价", () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-ds-"));
  try {
    const file = join(dir, "models.json");
    writeFileSync(
      file,
      JSON.stringify({
        providers: {
          deepseek: {
            models: [
              {
                id: "deepseek-flash",
                cost: { input: 2.13, output: 8.52, cacheRead: 0.043, cacheWrite: 0, currency: "CNY" },
              },
            ],
          },
        },
      }),
    );
    assert.equal(ensureDeepseekCnyPricing(dir), true);
    const out = JSON.parse(readFileSync(file, "utf8"));
    const flash = out.providers.deepseek.models.find((m: { id: string }) => m.id === "deepseek-flash");
    assert.equal(flash.cost.input, 2);
    assert.equal(flash.cost.output, 8);
    assert.equal(flash.cost.cacheRead, 0.04);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("用户自定义的人民币价不被覆盖", () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-ds-"));
  try {
    const file = join(dir, "models.json");
    writeFileSync(
      file,
      JSON.stringify({
        providers: {
          deepseek: {
            models: [
              {
                id: "deepseek-flash",
                cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0, currency: "CNY" },
              },
            ],
          },
        },
      }),
    );
    ensureDeepseekCnyPricing(dir);
    const out = JSON.parse(readFileSync(file, "utf8"));
    const flash = out.providers.deepseek.models.find((m: { id: string }) => m.id === "deepseek-flash");
    assert.equal(flash.cost.input, 1);
    assert.equal(flash.cost.output, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
