/**
 * P2 验收：派工走持久队列。start 只入队，drain 之后才真的 spawn；
 * 库里没有行 = 没有派工，崩溃最坏是"活没开始"，不会"派了两次"。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  Engine,
  type AssessmentOutcome,
  type MandateBasis,
  type Policy,
  type Ticket,
  type Trigger,
} from "../../../packages/superagent-core/src/core/index.ts";
import { SuperagentStore } from "../store.ts";
import { Effects } from "../effects.ts";
import { PiForgeExecutor, type SpawnOutcome } from "./pi-executor.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const NOW_MS = 1000;
const BASIS: MandateBasis = { via: "addressed", addressed: "mention", source: "github", row: "issue", sender: "u1" };

interface Rig {
  store: SuperagentStore;
  effects: Effects;
  engine: Engine;
  executor: PiForgeExecutor;
  calls: string[];
  reported: { state: string; summary: string }[];
  started: string[];
  trigger: Trigger;
  accept: AssessmentOutcome;
}

function rig(options: { spawn?: () => Promise<SpawnOutcome> } = {}): Rig {
  const store = new SuperagentStore(":memory:");
  const effects = new Effects(store, { now: () => NOW_MS });
  const calls: string[] = [];
  const reported: { state: string; summary: string }[] = [];
  const started: string[] = [];
  const policy: Policy = {
    version: "policy-1", paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: "explicit", basis: BASIS }),
    revalidate: () => true, admitsInferred: () => true,
  };
  // 闭包里要在构造后再赋值：先声明、后指向（构造时 executor/assessor 已经捕获了 getter）
  // eslint-disable-next-line prefer-const
  let engine: Engine;
  const executor = new PiForgeExecutor(() => engine, {
    root: "work",
    spawn: async () => {
      calls.push("spawn");
      return options.spawn ? options.spawn() : { ok: true, text: "改完了" };
    },
    effects,
    readTicket: (id: string) => store.tickets.get(id),
  });
  executor.connect();
  engine = new Engine({
    repo: store,
    policy: () => policy,
    scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: () => {} },
    executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
    now: () => NOW,
  });
  const report = engine.report.bind(engine);
  engine.report = (ticketId: string, value: { state: string; summary: string }) => {
    reported.push({ state: value.state, summary: value.summary });
    return report(ticketId, value as never);
  };
  const assignmentStarted = engine.assignmentStarted.bind(engine);
  engine.assignmentStarted = (ticketId: string, assignmentId: string) => {
    started.push(assignmentId);
    return assignmentStarted(ticketId, assignmentId);
  };
  const trigger: Trigger = {
    id: "t1", source: "github", threads: [{ source: "github", id: "issue:1" }],
    actor: { source: "github", id: "u1" }, human: true, addressed: "mention",
    at: NOW, text: "please fix", meta: {},
  };
  const accept: AssessmentOutcome = {
    kind: "accept", title: "修 flaky test", scope: "只改 tests/", reason: "明确要求", acknowledgement: "收到",
  };
  return { store, effects, engine, executor, calls, reported, started, trigger, accept };
}

function openTicket(rig: Rig): Ticket {
  rig.engine.receive(rig.trigger);
  rig.engine.evaluateDue();
  const { ticketId } = rig.engine.decide("t1", rig.accept);
  return rig.store.tickets.get(ticketId!)!;
}

test("start 只入队，drain 之后才 spawn", async () => {
  const r = rig();
  const ticket = openTicket(r);
  assert.equal(r.calls.length, 0, "入队阶段不许 spawn");
  assert.equal(r.effects.pending("launch"), true);
  assert.equal(ticket.assignments[0]!.state, "pending");

  await r.effects.drain();
  assert.deepEqual(r.calls, ["spawn"]);
  assert.deepEqual(r.started, [ticket.assignments[0]!.id]);
  assert.equal(r.reported.at(-1)!.state, "ready");
  assert.equal(r.effects.pending("launch"), false, "跑完行要清掉");
  r.store.close();
});

test("已经结束的 Ticket：重启后残留的 launch 行被放过，不会复活", async () => {
  const r = rig();
  const ticket = openTicket(r);
  const assignmentId = ticket.assignments[0]!.id;
  r.engine.stopTicket(ticket.id, "人说别做了");
  assert.equal(r.effects.pending("launch"), false, "stop 要顺手取消还没跑的 launch");

  r.effects.enqueue("launch", assignmentId, { ticketId: ticket.id, assignmentId });
  await r.effects.drain();
  assert.equal(r.calls.length, 0, "已结束的 ticket 不得再 spawn");
  assert.equal(r.effects.pending("launch"), false);
  r.store.close();
});

test("spawn 失败时 launch 行不再重试（失败写在 Ticket 上，由人决定重试）", async () => {
  const r = rig({ spawn: async () => ({ ok: false, text: "", error: "子 Agent 起不来" }) });
  const ticket = openTicket(r);
  await r.effects.drain();
  assert.equal(r.reported.at(-1)!.state, "failed");
  assert.equal(r.effects.pending("launch"), false, "行已结算；重试是人的决定，不是队列的");
  assert.equal(ticket.assignments[0]!.state, "pending", "域里的 assignment 仍在等人处理");
  r.store.close();
});
