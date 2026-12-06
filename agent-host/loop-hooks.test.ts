import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookPointForEvent, loadHooks, runHooks } from "./loop-hooks.ts";

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-hooks-"));
  mkdirSync(join(dir, ".pi"), { recursive: true });
  return dir;
}

test("事件 → hook 点：验收红算 task.blocked，不是 verified", () => {
  assert.equal(hookPointForEvent({ type: "verify", ok: true }), "task.verified");
  assert.equal(hookPointForEvent({ type: "verify", ok: false }), "task.blocked");
  assert.equal(hookPointForEvent({ type: "dispatch" }), "task.dispatch");
  assert.equal(hookPointForEvent({ type: "stop" }), "loop.stop");
  assert.equal(hookPointForEvent({ type: "artifact-missing" }), null);
});

test("配置解析：字符串简写、blocking、非法命令跳过", () => {
  const dir = workspace();
  try {
    writeFileSync(
      join(dir, ".pi", "hooks.json"),
      JSON.stringify({
        "task.verified": ["echo ok", { command: "node -e 1", blocking: true, timeoutMs: 500 }],
        "loop.stop": [{ command: "   " }],
      }),
      "utf8",
    );
    const config = loadHooks(dir);
    assert.equal(config["task.verified"]?.length, 2);
    const second = config["task.verified"]?.[1];
    assert.equal(typeof second === "object" ? second.blocking : undefined, true);
    assert.equal(config["loop.stop"], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("配置坏了当没配：观测面语法错误不能停摆 loop", () => {
  const dir = workspace();
  try {
    writeFileSync(join(dir, ".pi", "hooks.json"), "{oops", "utf8");
    assert.deepEqual(loadHooks(dir), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("执行器按顺序跑完并带上环境变量", async () => {
  const dir = workspace();
  try {
    const seen: Array<{ command: string; env: Record<string, string> }> = [];
    const results = await runHooks(dir, "task.verified", {
      config: { "task.verified": ["a", { command: "b" }] },
      env: { PI_TASK_ID: "t1" },
      runner: async (command, _cwd, _timeout, env) => {
        seen.push({ command, env });
        return { ok: command === "a", code: command === "a" ? 0 : 1, output: "" };
      },
    });
    assert.deepEqual(seen.map((item) => item.command), ["a", "b"]);
    assert.equal(seen[0].env.PI_TASK_ID, "t1");
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没配这个点 → 不跑任何命令", async () => {
  const dir = workspace();
  try {
    assert.deepEqual(await runHooks(dir, "loop.start"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
