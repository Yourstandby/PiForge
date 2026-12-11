/**
 * 授权层（docs/002）：门（gate）与 observe 模式。
 *
 * 这里钉的是四个判断：
 *   1. 名单上的人 @ 了才算明确请求；
 *   2. 陌生人的消息默认什么都不给，除非 admission 表格子改成 explicit/inferred；
 *   3. 机器人最多 inferred，且必须在名单里；
 *   4. observe 模式把 inferred accept 变成一条 would_accept 记录——判断了但不执行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type {
  AssessmentOutcome,
  SourceScope,
  Thread,
  Ticket,
  Trigger,
} from "../../packages/superagent-core/src/core/index.ts";
import { assessmentOutcome, createPolicy, defaultAdmission, type PolicyRules } from "./policy.ts";

const AT = "2026-01-01T00:00:00.000Z";
const scope: SourceScope = { scope: () => ({ listened: true, observed: false, row: "issue" }) };
const thread = { key: "github:acme/app#1", ref: { source: "github", id: "acme/app#1" }, createdAt: AT, subscriptions: [], correlated: [], pending: [], meta: {} } as unknown as Thread;

function trigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: "t1", source: "github", threads: [{ source: "github", id: "acme/app#1" }],
    actor: { source: "github", id: "alice" }, human: true, at: AT, text: "hi", meta: {},
    ...overrides,
  };
}

function rules(overrides: Partial<PolicyRules> = {}): PolicyRules {
  return { version: "p1", acceptMode: "auto", allowed: ["alice"], bots: ["ci-bot"], enabledRules: ["bug"], ...overrides };
}

const accept: AssessmentOutcome = { kind: "accept", title: "修 bug", scope: "tests/", reason: "明确要求", rules: ["bug"] };

test("名单上的人 @ 了 → explicit；没 @ → 按表格子（默认 inferred）", () => {
  const policy = createPolicy(rules(), scope);
  const addressed = policy.gate(trigger({ addressed: "mention" }), thread, []);
  assert.equal(addressed.admissible, true);
  assert.equal(addressed.admissible && addressed.strength, "explicit");

  const quiet = policy.gate(trigger(), thread, []);
  assert.equal(quiet.admissible && quiet.strength, "inferred");
  assert.equal(quiet.admissible && quiet.basis.via, "admission");
});

test("off 模式下 inferred 一律不准入（连候选都不产生）", () => {
  const policy = createPolicy(rules({ acceptMode: "off" }), scope);
  const result = policy.gate(trigger(), thread, []);
  assert.equal(result.admissible, false);
  assert.equal(!result.admissible && result.reason, "admission_ignored");
});

test("陌生人：默认 ignore，改成 explicit 才放行；已有活人跟进时按 followup", () => {
  const strict = createPolicy(rules(), scope);
  const stranger = trigger({ actor: { source: "github", id: "mallory" }, addressed: "mention" });
  assert.equal(strict.gate(stranger, thread, []).admissible, false);

  const loose = createPolicy(rules({ admission: { issue: { ...defaultAdmission, unlistedAddressed: "explicit" } } }), scope);
  const allowed = loose.gate(stranger, thread, []);
  assert.equal(allowed.admissible && allowed.strength, "explicit");

  const followup = strict.gate(trigger({ actor: { source: "github", id: "bob" } }), thread, [{ id: "tk1" } as Ticket]);
  assert.equal(followup.admissible, false, "陌生人跟进已有工单：默认格子是 ignore");

  const followupLoose = createPolicy(rules({ admission: { issue: { ...defaultAdmission, unlistedUnaddressed: "inferred" } } }), scope);
  const inferred = followupLoose.gate(trigger({ actor: { source: "github", id: "bob" } }), thread, [{ id: "tk1" } as Ticket]);
  assert.equal(inferred.admissible && inferred.strength, "inferred");
});

test("机器人：不在名单里什么都不给；在名单里最多 inferred", () => {
  const policy = createPolicy(rules(), scope);
  const bot = trigger({ human: false, actor: { source: "github", id: "random-bot" }, addressed: "mention" });
  assert.equal(policy.gate(bot, thread, []).admissible, false);

  const listed = trigger({ human: false, actor: { source: "github", id: "ci-bot" }, addressed: "mention" });
  const result = policy.gate(listed, thread, []);
  assert.equal(result.admissible && result.strength, "inferred");
  assert.equal(result.admissible && result.basis.via, "bot");

  const robot = createPolicy(rules({ acceptMode: "observe" }), scope);
  const observed = robot.gate(listed, thread, []);
  assert.equal(observed.admissible && observed.strength, "inferred", "observe 仍然判断，只是不执行");
});

test("revalidate：人离开名单、机器人离开名单，旧的 Mandate 就不成立", () => {
  const { createPolicy: make } = { createPolicy };
  const mandate = (actor: string, via: "addressed" | "bot") => ({
    strength: via === "addressed" ? ("explicit" as const) : ("inferred" as const),
    policyVersion: "p1",
    basis: via === "addressed" ? { via: "addressed" as const, addressed: "mention" as const } : { via: "bot" as const, observation: { mode: "auto" as const } },
    actor: { source: "github", id: actor },
    scope: "tests/",
  });
  assert.equal(make(rules(), scope).revalidate(mandate("alice", "addressed")), true);
  assert.equal(make(rules({ allowed: [] }), scope).revalidate(mandate("alice", "addressed")), false);
  assert.equal(make(rules(), scope).revalidate(mandate("ci-bot", "bot")), true);
  assert.equal(make(rules({ bots: [] }), scope).revalidate(mandate("ci-bot", "bot")), false);
});

test("observe：推断出来的 accept 变成 would_accept 记录，一行都不执行", () => {
  const observe = createPolicy(rules({ acceptMode: "observe" }), scope);
  const outcome = assessmentOutcome(accept, observe, "inferred");
  assert.equal(outcome.kind, "ignore");
  assert.equal(outcome.kind === "ignore" && outcome.reason, "would_accept");
  assert.deepEqual(outcome.kind === "ignore" ? (outcome.audit as { wouldAccept: { title: string } }).wouldAccept.title : undefined, "修 bug");

  const auto = createPolicy(rules(), scope);
  assert.equal(assessmentOutcome(accept, auto, "inferred").kind, "accept");
  assert.equal(assessmentOutcome(accept, auto, "explicit").kind, "accept", "明确请求不受模式影响");

  const ruleOff = createPolicy(rules({ enabledRules: [] }), scope);
  assert.equal(assessmentOutcome(accept, ruleOff, "inferred").kind, "ignore", "规则没启用就不能推断接单");
});
