/**
 * P0 冒烟：vendor 进来的 dsh-superagent core 能在 PiForge 的 Node 24 运行时里跑通
 * receive → evaluateDue → decide(accept) → Assignment → report(ready)。
 *
 * 只用 MemoryRepositories（上游自带），不碰磁盘、不碰 Electron、不碰真实 Source。
 * 它证明的是接缝成立，不是业务正确。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  Engine,
  MemoryRepositories,
  ticketStage,
  type AssessmentOutcome,
  type Candidate,
  type MandateBasis,
  type Policy,
  type Trigger,
} from "../../packages/superagent-core/src/core/index.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const MANIFEST = {
  source: "github",
  thread: "issue:1",
  address: { kind: "issue", number: "1" },
} as const;
const BASIS: MandateBasis = { via: "addressed", addressed: "mention", source: "github", row: "issue", sender: "u1" };

function harness() {
  const repo = new MemoryRepositories();
  const assessed: Candidate[] = [];
  const launched: string[] = [];
  const stopped: string[] = [];
  const sent: string[] = [];
  const policy: Policy = {
    version: "policy-1",
    paused: false,
    evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: "explicit", basis: BASIS }),
    revalidate: () => true,
    admitsInferred: () => true,
  };
  const engine = new Engine({
    repo,
    policy: () => policy,
    scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: (candidate) => { assessed.push(candidate); } },
    executor: {
      start: (_ticket, assignment) => { launched.push(assignment.id); },
      deliver: () => {},
      stop: (_ticket, assignment) => { stopped.push(assignment.id); },
    },
    outbox: { send: (message) => { sent.push(message.id); }, status: () => undefined, withdraw: () => {} },
    now: () => NOW,
  });
  const trigger = (id: string): Trigger => ({
    id,
    source: "github",
    threads: [{ source: "github", id: "issue:1" }],
    actor: { source: "github", id: "u1" },
    human: true,
    addressed: "mention",
    at: NOW,
    text: "please fix the flaky test",
    channel: MANIFEST,
    meta: {},
  });
  return { engine, repo, assessed, launched, stopped, sent, trigger };
}

const accept: AssessmentOutcome = {
  kind: "accept",
  title: "修 flaky test",
  scope: "只改 tests/",
  reason: "明确要求",
  acknowledgement: "收到，我看一下",
};

test("一条 Trigger 走到 Ticket + Assignment", () => {
  const { engine, repo, assessed, launched, sent, trigger } = harness();
  assert.equal(engine.receive(trigger("t1")), "stored");
  engine.evaluateDue();
  assert.equal(assessed.length, 1, "候选应交给 assessor");

  const decision = engine.decide("t1", accept);
  assert.equal(decision.kind, "accept");
  assert.ok(decision.ticketId, "accept 必须产生 ticket");
  assert.equal(launched.length, 1, "accept 必须启动一个 Assignment");
  assert.ok(sent.length >= 1, "接受时应排入一条确认消息");

  const ticket = repo.tickets.get(decision.ticketId!);
  assert.ok(ticket);
  assert.equal(ticket!.mandate.strength, "explicit");
  assert.equal(ticket!.mandate.policyVersion, "policy-1");
  assert.equal(ticket!.assignments.length, 1);
  assert.equal(ticket!.assignments[0]!.state, "pending");
  assert.deepEqual(ticketStage(ticket!), { stage: "working", action: "queued" });
});

test("同一个 Trigger 送两次只产生一个 Ticket", () => {
  const { engine, repo, trigger } = harness();
  engine.receive(trigger("t1"));
  assert.equal(engine.receive(trigger("t1")), "duplicate");
  engine.evaluateDue();
  engine.decide("t1", accept);
  const before = repo.tickets.list().length;
  assert.equal(engine.receive(trigger("t1")), "duplicate");
  engine.evaluateDue();
  assert.equal(repo.tickets.list().length, before, "重复投递不得产生第二个 Ticket");
  assert.equal(before, 1);
});

test("Assignment 启动后 ready 报告能结束 Ticket", () => {
  const { engine, repo, trigger } = harness();
  engine.receive(trigger("t1"));
  engine.evaluateDue();
  const { ticketId } = engine.decide("t1", accept);
  const ticket = repo.tickets.get(ticketId!)!;
  const assignmentId = ticket.assignments[0]!.id;

  engine.assignmentStarted(ticketId!, assignmentId);
  assert.equal(repo.tickets.get(ticketId!)!.assignments[0]!.state, "running");
  assert.deepEqual(ticketStage(repo.tickets.get(ticketId!)!), { stage: "working" });

  engine.report(ticketId!, { state: "ready", summary: "改完了，PR 在这里" });
  const ended = repo.tickets.get(ticketId!)!;
  assert.deepEqual(ticketStage(ended), { stage: "ended" });
  assert.ok(ended.ended, "没有 follow 的 PR 时 ready 应结束 Ticket");
  assert.equal(ended.ended!.outcome, "completed");
});
