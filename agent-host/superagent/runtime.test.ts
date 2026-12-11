/**
 * P2.5 验收：组合根能开机、能恢复、能关；一次 pass 把"到期 effect + 到期 Eval"推一格。
 *
 * 三个场景就是三条纪律：
 *   1. 派工必须经过队列（accept 之后不 spawn，pass 之后才 spawn）；
 *   2. 进程重启不丢活（库里的 launch 行在新进程里被接着跑）；
 *   3. 死在半路的 Assignment 会被域判定"带恢复说明重启"，且 tánh 工单不会被复活。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AssessmentOutcome,
  MandateBasis,
  Policy,
  Trigger,
} from "../../packages/superagent-core/src/core/index.ts";
import { SuperagentRuntime } from "./runtime.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const BASIS: MandateBasis = { via: "addressed", addressed: "mention", source: "github", row: "issue", sender: "u1" };
const ACCEPT: AssessmentOutcome = {
  kind: "accept", title: "修 flaky test", scope: "只改 tests/", reason: "明确要求", acknowledgement: "收到",
};

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "superagent-runtime-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runtime(dir: string, calls: string[], options: { spawnDelay?: boolean } = {}) {
  const policy: Policy = {
    version: "policy-1", paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: "explicit", basis: BASIS }),
    revalidate: () => true, admitsInferred: () => true,
  };
  return new SuperagentRuntime({
    stateDir: dir,
    policy: () => policy,
    scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: () => {} },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    spawn: async (input) => { calls.push(input.name); return options.spawnDelay ? { ok: true, text: "第二轮" } : { ok: true, text: "改完了" }; },
    intervalMs: 60_000,
    clock: () => NOW,
  });
}

const trigger: Trigger = {
  id: "t1", source: "github", threads: [{ source: "github", id: "issue:1" }],
  actor: { source: "github", id: "u1" }, human: true, addressed: "mention",
  at: NOW, text: "please fix", meta: {},
};

test("accept 只入队，pass 之后才 spawn，跑完 Ticket 结束", async () => {
  const { dir, cleanup } = tempDir();
  const calls: string[] = [];
  const app = runtime(dir, calls);
  const ticketId = app.engine.decide((() => { app.engine.receive(trigger); app.engine.evaluateDue(); return "t1"; })(), ACCEPT).ticketId!;
  assert.deepEqual(calls, [], "decide 之后不许直接派工");
  assert.equal(app.effects.pending("launch"), true);

  await app.passes.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], `worker-${ticketId}`);
  assert.equal(app.store.tickets.get(ticketId)!.ended?.outcome, "completed");
  assert.equal(app.effects.pending("launch"), false);
  await app.stop();
  cleanup();
});

test("重启：库里的 launch 行在新进程里被接着跑（kill -9）", async () => {
  const { dir, cleanup } = tempDir();
  const first: string[] = [];
  const a = runtime(dir, first);
  a.engine.receive(trigger);
  a.engine.evaluateDue();
  const ticketId = a.engine.decide("t1", ACCEPT).ticketId!;
  assert.equal(a.effects.pending("launch"), true);
  await a.stop();
  assert.deepEqual(first, [], "第一个进程一行都没跑");

  const second: string[] = [];
  const b = runtime(dir, second);
  await b.start();
  assert.deepEqual(second, [`worker-${ticketId}`], "新进程启动时把遗留的派工跑掉");
  assert.equal(b.store.tickets.get(ticketId)!.ended?.outcome, "completed");
  await b.stop();
  cleanup();
});

test("死在半路的 Assignment：新进程带恢复说明重启，工单不复活也不会丢", async () => {
  const { dir, cleanup } = tempDir();
  const first: string[] = [];
  const a = runtime(dir, first);
  a.engine.receive(trigger);
  a.engine.evaluateDue();
  const ticketId = a.engine.decide("t1", ACCEPT).ticketId!;
  const assignmentId = a.store.tickets.get(ticketId)!.assignments[0]!.id;
  a.engine.assignmentStarted(ticketId, assignmentId);
  assert.equal(a.store.tickets.get(ticketId)!.assignments[0]!.state, "running");
  await a.stop();

  const second: string[] = [];
  const b = runtime(dir, second);
  await b.start();
  const ticket = b.store.tickets.get(ticketId)!;
  assert.equal(ticket.assignments.length, 2, "恢复会派新的 Assignment，旧的不复活");
  assert.equal(ticket.assignments[0]!.state, "ended");
  assert.match(String(ticket.assignments[0]!.endedReason), /restart/i);
  assert.equal(second.length, 1, "新 Assignment 被真的跑了一次");
  assert.match(String(ticket.assignments[0]!.endedReason), /hostRestarted|restart/i);
  await b.stop();
  cleanup();
});

test("Source 每轮被拉一次：Trigger 进域 → 产生候选（只读闭环）", async () => {
  const { dir, cleanup } = tempDir();
  const assessed: string[] = [];
  const candidates: string[] = [];
  const app = new SuperagentRuntime({
    stateDir: dir,
    policy: () => ({
      version: "policy-1", paused: false, evalTimeoutMs: 60_000,
      gate: () => ({ admissible: true, strength: "explicit", basis: BASIS }),
      revalidate: () => true, admitsInferred: () => true,
    }),
    scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: (candidate) => { assessed.push(candidate.evalId); candidates.push(candidate.triggers.map((t) => t.id).join(",")); } },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    spawn: async () => ({ ok: true, text: "不应被调用" }),
    sources: [{ poll: async () => ({ triggers: [trigger] }) }],
    intervalMs: 60_000,
    clock: () => NOW,
  });
  await app.passes.tick();
  assert.equal(app.store.triggers.get("t1")?.id, "t1", "Trigger 落库");
  assert.equal(assessed.length, 1, "候选交给 assessor");
  assert.equal(candidates[0], "t1");
  assert.deepEqual(app.store.threads.active().map((thread) => thread.key), ["github:issue:1"], "Thread 处于 active（Eval 在跑或排队）");
  await app.stop();
  cleanup();
});

test("关了就关干净：stop 之后 pass 不再 tick", async () => {
  const { dir, cleanup } = tempDir();
  const calls: string[] = [];
  const app = runtime(dir, calls);
  await app.stop();
  await assert.rejects(async () => app.passes.tick(), /已停止/, "关掉的运行时不该还能推事情");
  cleanup();
});
