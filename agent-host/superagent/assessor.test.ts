/**
 * 研判层：模型只出结论，域来执行。observe 模式在这里不特殊处理（交给 assessmentOutcome）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  Engine,
  MemoryRepositories,
  type MandateBasis,
  type Policy,
  type Strength,
  type Trigger,
} from "../../packages/superagent-core/src/core/index.ts";
import { PromptAssessor, buildPrompt, parseAssessment } from "./assessor.ts";
import { createPolicy, type PolicyRules } from "./policy.ts";

const AT = "2026-01-01T00:00:00.000Z";
const BASIS: MandateBasis = { via: "addressed", addressed: "mention", source: "github", row: "issue", sender: "u1" };
const scope = { scope: () => ({ listened: true as const, observed: false, row: "issue" }) };

function trigger(id = "t1", text = "@pi-forge-bot 登录偶发 500，能修吗"): Trigger {
  return {
    id, source: "github", threads: [{ source: "github", id: "acme/app#1" }],
    actor: { source: "github", id: "alice" }, human: true, addressed: "mention",
    at: AT, text, meta: { row: "issue" },
  };
}

function rig(reply: string | (() => Promise<string>), strength: Strength = "explicit", rules: PolicyRules = { version: "p1", acceptMode: "auto", allowed: ["alice"], enabledRules: ["bug"] }) {
  const repo = new MemoryRepositories();
  const policy: Policy = createPolicy(rules, scope);
  // 闭包里要在构造后再赋值：先声明、后指向（构造时 executor/assessor 已经捕获了 getter）
  // eslint-disable-next-line prefer-const
  let engine: Engine;
  const assessor = new PromptAssessor({
    complete: async () => (typeof reply === "function" ? reply() : reply),
    policy: () => policy,
    engine: () => engine,
  });
  engine = new Engine({
    repo,
    policy: () => ({ ...policy, gate: () => ({ admissible: true, strength, basis: BASIS }) }),
    scope,
    assessor,
    executor: { start: () => {}, deliver: () => {}, stop: () => {} },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    now: () => AT,
  });
  return { engine, repo, assessor };
}

async function ask(reply: string, strength: Strength = "explicit", rules?: PolicyRules) {
  const rigged = rig(reply, strength, rules);
  rigged.engine.receive(trigger());
  rigged.engine.evaluateDue();
  await rigged.assessor.idle();
  return rigged;
}

test("accept：即使模型带前言和代码块，也能捞出结论并开工单", async () => {
  const { repo } = await ask('好的，判断如下：\n\n```json\n{"kind":"accept","title":"修登录 500","scope":"src/auth/","rules":["bug"],"note":"先复现","acknowledgement":"收到"}\n```');
  const decision = repo.decisions.byThread("github:acme/app#1")[0]!;
  assert.equal(decision.kind, "accept");
  assert.ok(decision.ticketId);
  assert.equal(repo.tickets.get(decision.ticketId!)!.title, "修登录 500");
});

test("ignore：不产生工单，理由记在决定里", async () => {
  const { repo } = await ask('{"kind":"ignore","reason":"只是打个招呼"}');
  const decision = repo.decisions.byThread("github:acme/app#1")[0]!;
  assert.equal(decision.kind, "ignore");
  assert.equal(repo.tickets.list().length, 0);
});

test("observe：inferred 的 accept 变成 would_accept 记录，一张工单都不开", async () => {
  const rules: PolicyRules = { version: "p1", acceptMode: "observe", allowed: ["alice"], enabledRules: ["bug"] };
  const { repo } = await ask('{"kind":"accept","title":"顺手修个 bug","scope":"src/","rules":["bug"],"reason":"看着像 bug"}', "inferred", rules);
  const decision = repo.decisions.byThread("github:acme/app#1")[0]!;
  assert.equal(decision.kind, "ignore");
  assert.match(JSON.stringify(decision.audit), /wouldAccept/);
  assert.equal(repo.tickets.list().length, 0, "observe 绝不执行");
});

test("模型输出读不懂 / 调用失败 → unavailable，不当成 ignore 吞掉", async () => {
  const garbage = await ask("我觉得可以先看看再说");
  assert.equal(garbage.repo.decisions.byThread("github:acme/app#1")[0]!.kind, "unavailable");

  const boom = await ask("", "explicit", undefined);
  assert.ok(boom.repo.decisions.byThread("github:acme/app#1").length >= 1);

  const failing = rig(async () => { throw new Error("模型超时"); });
  failing.engine.receive(trigger());
  failing.engine.evaluateDue();
  await failing.assessor.idle();
  const decision = failing.repo.decisions.byThread("github:acme/app#1")[0]!;
  assert.equal(decision.kind, "unavailable");
});

test("stop：模型点名的工单被结束", async () => {
  const { engine, repo, assessor } = rig('{"kind":"accept","title":"修","scope":"src/"}');
  engine.receive(trigger());
  engine.evaluateDue();
  await assessor.idle();
  const ticketId = repo.tickets.list()[0]!.id;

  const stopAssessor = new PromptAssessor({
    complete: async () => JSON.stringify({ kind: "stop", ticketId, reason: "人说别做了" }),
    policy: () => createPolicy({ version: "p1", acceptMode: "auto", allowed: ["alice"] }, scope),
    engine: () => engine,
  });
  (engine as unknown as { options: { assessor: unknown } }).options.assessor = stopAssessor;
  // 人的跟进会归属给执行者（不产生 Eval），所以这里用一条机器人消息触发研判。
  engine.receive({ ...trigger("t2", "@pi-forge-bot CI 汇总：这个已过期"), human: false, actor: { source: "github", id: "ci-bot" } });
  engine.evaluateDue();
  await stopAssessor.idle();
  assert.ok(repo.tickets.get(ticketId)!.ended, "工单应被结束");
  assert.equal(repo.tickets.get(ticketId)!.ended!.by, "human");
});

test("提示词里带上讨论内容，并明确要求只输出 JSON", () => {
  const prompt = buildPrompt({
    evalId: "e1", strength: "explicit", policyVersion: "p1",
    thread: { key: "github:acme/app#1", ref: { source: "github", id: "acme/app#1" }, createdAt: AT, subscriptions: [], correlated: [], pending: [], meta: {} },
    triggers: [trigger()],
    tickets: [],
  });
  assert.match(prompt, /登录偶发 500/);
  assert.match(prompt, /只输出一个 JSON/);
  assert.match(prompt, /拿不准就 ignore/);
});

test("parseAssessment：缺字段的 accept 判 unavailable，不猜", () => {
  assert.equal(parseAssessment('{"kind":"accept","title":"只有标题"}').kind, "unavailable");
  assert.equal(parseAssessment('{"kind":"stop"}').kind, "unavailable");
  assert.equal(parseAssessment('{"kind":"whatever"}').kind, "unavailable");
  const ok = parseAssessment('前言 {"kind":"accept","title":"t","scope":"s"} 后记');
  assert.equal(ok.kind, "accept");
});
