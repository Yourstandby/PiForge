import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_GUARD_GRACE_MS,
  turnEndGuardEnabled,
  buildTurnEndFollowUp,
  decideTurnEndGuard,
  detectLiveWork,
  maybeGuardTurnEnd,
  readSupervisionBeacon,
  resetTurnEndGuardForTest,
  touchSupervisionBeacon,
} from "./turnend-guard.ts";

function workspace(plan?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "piforge-guard-"));
  if (plan !== undefined) {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "project.json"), JSON.stringify(plan), "utf8");
  }
  return dir;
}

const now = 5_000_000;

test("无活直接放行：没有计划文件就是没有活", () => {
  const dir = workspace();
  assert.deepEqual(detectLiveWork(dir), []);
  const decision = decideTurnEndGuard({ now, lastBeatAt: null, liveWork: [], followUpsInWindow: 0 });
  assert.equal(decision.action, "idle");
});

test("只把 running / blocked 当活：pending 不算", () => {
  const dir = workspace({
    nodes: [
      { taskId: "a", status: "running" },
      { taskId: "b", status: "pending" },
      { taskId: "c", status: "blocked" },
      { taskId: "d", status: "verified" },
    ],
  });
  assert.deepEqual(detectLiveWork(dir), ["running:a", "blocked:c"]);
});

test("心跳新鲜 → 不打扰；心跳过期 → 续一轮", () => {
  const live = ["running:a"];
  const fresh = decideTurnEndGuard({ now, lastBeatAt: now - 1000, liveWork: live, followUpsInWindow: 0 });
  assert.equal(fresh.action, "idle");
  assert.match(fresh.reason, /心跳新鲜/);

  const stale = decideTurnEndGuard({
    now,
    lastBeatAt: now - DEFAULT_GUARD_GRACE_MS - 1,
    liveWork: live,
    followUpsInWindow: 0,
  });
  assert.equal(stale.action, "follow-up");
  assert.match(stale.reason, /带活停手/);

  const never = decideTurnEndGuard({ now, lastBeatAt: null, liveWork: live, followUpsInWindow: 0 });
  assert.equal(never.action, "follow-up", "从未有过心跳按过期算：监督根本没起来过");
});

test("预算用完就安静：反复续同一件事该人看", () => {
  const decision = decideTurnEndGuard({
    now,
    lastBeatAt: null,
    liveWork: ["running:a"],
    followUpsInWindow: 3,
    budget: 3,
  });
  assert.equal(decision.action, "idle");
  assert.match(decision.reason, /上限/);
});

test("心跳文件：写什么读什么，缺失返回 null", () => {
  const dir = workspace();
  assert.equal(readSupervisionBeacon(dir), null);
  touchSupervisionBeacon(dir, 123);
  assert.equal(readSupervisionBeacon(dir), 123);
});

test("完整守卫：第一次续轮，第二次因预算不再重复发", async () => {
  resetTurnEndGuardForTest();
  const dir = workspace({ nodes: [{ taskId: "a", status: "running" }] });
  const sent: string[] = [];
  const deps = {
    cwd: dir,
    sessionKey: "s1",
    now,
    graceMs: 1000,
    budget: 1,
    followUp: async (message: string) => {
      sent.push(message);
    },
  };
  const first = await maybeGuardTurnEnd(deps);
  assert.equal(first.action, "follow-up");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /loop_status/);

  const second = await maybeGuardTurnEnd({ ...deps, now: now + 1000 });
  assert.equal(second.action, "idle");
  assert.equal(sent.length, 1, "预算已用完，不许重复扰人");
});

test("守卫自身失败也必须放行（不当出话的前置条件）", async () => {
  resetTurnEndGuardForTest();
  const dir = workspace({ nodes: [{ taskId: "a", status: "running" }] });
  const decision = await maybeGuardTurnEnd({
    cwd: dir,
    sessionKey: "s2",
    now,
    followUp: async () => {
      throw new Error("dispatch 挂了");
    },
  });
  assert.equal(decision.action, "idle");
  assert.match(decision.reason, /守卫自身失败/);
});

test("调用方给的额外活也算活：派出子 agent 却没有 loop 计划时不会漏判", async () => {
  resetTurnEndGuardForTest();
  const dir = workspace();
  const sent: string[] = [];
  const decision = await maybeGuardTurnEnd({
    cwd: dir,
    sessionKey: "sub-1",
    now,
    followUp: async (message: string) => {
      sent.push(message);
    },
    extraLiveWork: ["subagent:Coder", "subagent:QA"],
  });
  assert.equal(decision.action, "follow-up");
  assert.match(decision.reason, /subagent:Coder/);
  assert.equal(sent.length, 1);
});

test("总开关：默认开，PIFORGE_TURNEND_GUARD=0 关（关掉后一次文件读都不做）", async () => {
  resetTurnEndGuardForTest();
  assert.equal(turnEndGuardEnabled({}), true);
  assert.equal(turnEndGuardEnabled({ PIFORGE_TURNEND_GUARD: "0" }), false);

  const previous = process.env.PIFORGE_TURNEND_GUARD;
  process.env.PIFORGE_TURNEND_GUARD = "0";
  try {
    const sent: string[] = [];
    const decision = await maybeGuardTurnEnd({
      cwd: "/这个目录根本不存在",
      sessionKey: "off",
      followUp: async (message: string) => {
        sent.push(message);
      },
    });
    assert.equal(decision.action, "idle");
    assert.match(decision.reason, /已关闭/);
    assert.equal(sent.length, 0);
  } finally {
    if (previous === undefined) delete process.env.PIFORGE_TURNEND_GUARD;
    else process.env.PIFORGE_TURNEND_GUARD = previous;
  }
});

test("续轮文案带定位信息，不复述全文", () => {
  const text = buildTurnEndFollowUp(["running:a", "blocked:b"]);
  assert.match(text, /running:a/);
  assert.ok(text.length < 400);
});
