/**
 * P1：PiForgeExecutor 把 `Executor` 端口接到 spawn 上。
 *
 * 断言的是接缝：谁被调用、按什么顺序、报回什么状态。
 * 不启动真实子 Agent —— spawn 是注入的假函数，这里就是在钉死契约。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Engine,
  MemoryRepositories,
  type AssessmentOutcome,
  type MandateBasis,
  type Policy,
  type Ticket,
  type Trigger,
} from "../../../packages/superagent-core/src/core/index.ts";
import { PiForgeExecutor, briefOf, shortName, type SpawnOutcome } from "./pi-executor.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const BASIS: MandateBasis = { via: "addressed", addressed: "mention", source: "github", row: "issue", sender: "u1" };
const ACCEPT: AssessmentOutcome = {
  kind: "accept",
  title: "修 flaky test",
  scope: "只改 tests/",
  reason: "明确要求",
  note: "先跑一遍复现",
  name: "fix-the-flaky-test",
};

/**
 * 等条件成立再断言：Engine 的 decide → start → spawn → report 是一串微任务/IO，
 * macOS runner 上比本地多几个 tick。固定等一个 setImmediate 就断言会偶发红
 * （实际里 h.started.length 0 !== 1），这里改成条件轮询。
 */
async function waitFor(check: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("等不到：" + label);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function harness(options: { spawn?: (input: { name: string; task: string; cwd: string }) => Promise<SpawnOutcome> } = {}) {
  const calls: { name: string; task: string; cwd: string }[] = [];
  const reported: { ticketId: string; state: string; summary: string }[] = [];
  const started: { ticketId: string; assignmentId: string }[] = [];
  const delivered: { ticketId: string; inputIds: string[] }[] = [];
  const read: string[][] = [];
  const stopped: string[] = [];
  // 注意：calls 由下面的 wrapper 记录，默认实现不能再 push，否则一次 spawn 记两条。
  const spawn = options.spawn ?? (async (_input: { name: string; task: string; cwd: string }) => ({ ok: true, text: "改完了" }));
  const policy: Policy = {
    version: "policy-1", paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: "explicit", basis: BASIS }),
    revalidate: () => true, admitsInferred: () => true,
  };
  // 闭包里要在构造后再赋值：先声明、后指向（构造时 executor/assessor 已经捕获了 getter）
  // eslint-disable-next-line prefer-const
  let engine: Engine;
  /* root 必须是可写目录：硬编码 "/work" 在 macOS runner 上建不出来（/ 不可写），
     executor 会停在「目录准备失败」，assignmentStarted 与 spawn 永远不发生。 */
  const executor = new PiForgeExecutor(() => engine, {
    root: mkdtempSync(join(tmpdir(), "piforge-executor-")),
    spawn: async (input) => { calls.push(input); return spawn(input); },
    stop: (name) => { stopped.push(name); return true; },
  });
  engine = new Engine({
    repo: new MemoryRepositories(),
    policy: () => policy,
    scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: () => {} },
    executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
    now: () => NOW,
  });
  const trigger = (id: string): Trigger => ({
    id, source: "github", threads: [{ source: "github", id: "issue:1" }],
    actor: { source: "github", id: "u1" }, human: true, addressed: "mention",
    at: NOW, text: "please fix", meta: {},
  });
  /** 走完 receive → evaluateDue → decide，拿到一个带 pending Assignment 的 ticket。 */
  function openTicket(): Ticket {
    engine.receive(trigger("t1"));
    engine.evaluateDue();
    const { ticketId } = engine.decide("t1", ACCEPT);
    return (engine as unknown as { options: { repo: { tickets: { get(id: string): Ticket } } } })
      .options.repo.tickets.get(ticketId!)!;
  }
  return { engine, executor, calls, reported, started, delivered, read, stopped, trigger, openTicket };
}

/** Engine 的 report 走的是它自己的实例；这里把 executor 内部调用记录下来供断言。 */
function wrap(engine: Engine, log: { reported: unknown[]; started: unknown[]; delivered: unknown[]; read: unknown[] }) {
  const report = engine.report.bind(engine);
  engine.report = (ticketId, value) => { log.reported.push({ ...value, ticketId }); return report(ticketId, value); };
  const started = engine.assignmentStarted.bind(engine);
  engine.assignmentStarted = (ticketId, assignmentId) => { log.started.push({ ticketId, assignmentId }); return started(ticketId, assignmentId); };
  const delivered = engine.inputsDelivered.bind(engine);
  engine.inputsDelivered = (ticketId, assignmentId, ids) => { log.delivered.push({ ticketId, inputIds: ids }); return delivered(ticketId, assignmentId, ids); };
  const read = engine.inputsRead.bind(engine);
  engine.inputsRead = (ticketId, ids) => { log.read.push(ids); return read(ticketId, ids); };
}

test("prepare 定短名、目录与任务书，且是纯函数", () => {
  const { executor } = harness();
  const ticket = { id: "ticket-1", title: "Fix the Flaky Test!!", execution: undefined } as unknown as Ticket;
  const prepared = executor.prepare(ticket, ACCEPT as Extract<AssessmentOutcome, { kind: "accept" }>);
  assert.equal(prepared.execution!.name, "fix-the-flaky-test");
  assert.ok(prepared.execution!.directory.endsWith("fix-the-flaky-test"), prepared.execution!.directory);
  assert.match(prepared.execution!.assignment, /修 flaky test/);
  assert.match(prepared.execution!.assignment, /范围：只改 tests\//);
  assert.match(prepared.execution!.assignment, /先跑一遍复现/);
  assert.equal(ticket.execution, undefined, "不得改动传入的 Ticket");
  assert.equal(shortName(undefined, "abc12345678"), "ticket-12345678");
});

test("start → assignmentStarted → spawn → report ready，ticket 结束", async () => {
  const h = harness();
  wrap(h.engine, h);
  const ticket = h.openTicket();
  await waitFor(() => h.started.length === 1, "先回报 assignmentStarted");
  assert.equal(h.started.length, 1, "先回报 assignmentStarted");
  assert.equal(h.calls.length, 1, `spawn 应为一次，实际：${h.calls.map((call) => call.task.slice(0, 40)).join(" | ")}`);
  assert.equal(h.calls[0]!.name, `worker-${ticket.id}`);
  assert.equal(h.calls[0]!.cwd, ticket.execution!.directory);
  await waitFor(() => h.reported.length === 1, "ready 未回报");
  assert.equal(h.reported.length, 1);
  assert.equal(h.reported[0]!.state, "ready");
  assert.equal(h.reported[0]!.summary, "改完了");
});

test("spawn 抛异常 → report failed，不会静默吞掉", async () => {
  const h = harness({ spawn: async () => { throw new Error("子 Agent 起不来"); } });
  wrap(h.engine, h);
  h.openTicket();
  await waitFor(() => h.reported.length === 1, "failed 未回报");
  assert.equal(h.reported.length, 1);
  assert.equal(h.reported[0]!.state, "failed");
  assert.match(String(h.reported[0]!.summary), /起不来/);
});

test("同一个 Assignment 派两次只 spawn 一次", async () => {
  const gate = deferred<void>();
  const h = harness({ spawn: async () => { await gate.promise; return { ok: true, text: "done" }; } });
  wrap(h.engine, h);
  const ticket = h.openTicket();
  const assignment = ticket.assignments[0]!;
  h.executor.start(ticket, assignment);
  h.executor.start(ticket, assignment);
  await waitFor(() => h.calls.length === 1, "spawn 未发生");
  gate.resolve();
  await waitFor(() => h.reported.length === 1, "第一轮未结束");
  assert.equal(h.calls.length, 1, "重复 start 不得派第二次");
});

test("一轮中途到达的输入由下一轮带走，并如实回报 delivered/read", async () => {
  const first = deferred<SpawnOutcome>();
  let turn = 0;
  const h = harness({ spawn: async () => { turn += 1; return turn === 1 ? first.promise : { ok: true, text: "第二轮的结论" }; } });
  wrap(h.engine, h);
  const ticket = h.openTicket();
  await waitFor(() => h.calls.length === 1, "第一轮 spawn 未发生");

  h.engine.note(ticket.id, "CI 红了：tests/list.spec.ts:42");
  first.resolve({ ok: true, text: "第一轮" });
  await waitFor(() => h.calls.length === 2 && h.reported.length >= 1, "第二轮未跑");

  assert.equal(h.calls.length, 2, "带新输入应再跑一轮");
  assert.match(h.calls[1]!.task, /期间到达的新输入/);
  assert.match(h.calls[1]!.task, /CI 红了/);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.read.length, 1);
  assert.equal(h.reported.at(-1)!.state, "ready");
});

test("stop 杀的是 worker-<ticketId>，且不再报 ready", async () => {
  const gate = deferred<SpawnOutcome>();
  const h = harness({ spawn: async () => gate.promise });
  wrap(h.engine, h);
  const ticket = h.openTicket();
  await new Promise((resolve) => setImmediate(resolve));
  h.engine.stopTicket(ticket.id, "人说别做了");
  assert.deepEqual(h.stopped, [`worker-${ticket.id}`]);
  gate.resolve({ ok: true, text: "其实做完了" });
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.reported.filter((item) => item.state === "ready").length, 0, "停止后不得再报 ready");
});
