import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeUsage } from "./usage-summary.ts";

test("用量汇总按计价币种分桶：显式 CNY 的金额不进 USD 桶", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piforge-usage-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  try {
    const sessionDir = join(dir, "sessions", "--proj--");
    mkdirSync(sessionDir, { recursive: true });
    const now = Date.now();
    const rows = [
      { type: "session", id: "s1", cwd: "D:/proj" },
      {
        type: "message",
        timestamp: new Date(now).toISOString(),
        message: {
          role: "assistant",
          provider: "deepseek",
          model: "deepseek-flash",
          timestamp: now,
          usage: {
            input: 1000,
            output: 500,
            cacheRead: 2000,
            cacheWrite: 0,
            cost: { input: 0.0003, output: 0.0006, cacheRead: 0.000012, cacheWrite: 0, total: 0.000912, currency: "CNY" },
          },
        },
      },
      {
        type: "message",
        timestamp: new Date(now).toISOString(),
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-x",
          timestamp: now,
          usage: {
            input: 1000,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
          },
        },
      },
    ];
    writeFileSync(join(sessionDir, "s1.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
    process.env.PI_CODING_AGENT_DIR = dir;
    const summary = await summarizeUsage({ days: 7, now: now + 1000 });
    assert.ok(Math.abs(summary.totalCostCny - 0.000912) < 1e-9);
    assert.ok(Math.abs(summary.totalCostUsd - 0.02) < 1e-9);
    const cnyModel = summary.byModel.find((m) => m.model === "deepseek-flash");
    assert.ok(cnyModel);
    assert.ok(Math.abs(cnyModel.costCny - 0.000912) < 1e-9);
    assert.equal(cnyModel.costUsd, 0);
    assert.equal(cnyModel.priced, true);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
