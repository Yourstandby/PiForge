import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WEDGE_LIMIT, WakeLedger, classifyWake } from "./wake-classify.ts";

const now = 1_000_000;

test("声明等待未到期 → 吸收；到期后不再吸收", () => {
  const waiting = classifyWake({ kind: "stale", declaredWaitUntil: now + 60_000 }, { now });
  assert.equal(waiting.action, "absorb");
  assert.equal(waiting.absorbedBy, "declared-wait");

  const expired = classifyWake({ kind: "stale", declaredWaitUntil: now - 1 }, { now });
  assert.equal(expired.action, "surface", "等待已到期，按普通唤醒处理");
});

test("单个工具超阈优先于一切正面证据：必须上报", () => {
  const decision = classifyWake({ kind: "stale", blockedTool: true, positiveExecution: true }, { now });
  assert.equal(decision.action, "surface");
  assert.match(decision.reason, /^stale: /);
});

test("与目标相关（终态/待拍板/红灯）永不吸收", () => {
  const decision = classifyWake({ kind: "signal", goalRelevant: true, positiveExecution: true }, { now });
  assert.equal(decision.action, "surface");
});

test("heartbeat 无变化 → 吸收", () => {
  assert.equal(classifyWake({ kind: "heartbeat" }, { now }).absorbedBy, "no-change");
});

test("有正面执行证据 → 吸收，吸收够 wedge 上限后升级上报", () => {
  const first = classifyWake({ kind: "stale", positiveExecution: true }, { now, absorbedBefore: 0 });
  assert.equal(first.action, "absorb");
  const upgraded = classifyWake(
    { kind: "stale", positiveExecution: true },
    { now, absorbedBefore: DEFAULT_WEDGE_LIMIT },
  );
  assert.equal(upgraded.action, "surface");
  assert.match(upgraded.reason, /escalation/);
});

test("没有正面证据就必须叫人：停机不许被静默吞掉", () => {
  assert.equal(classifyWake({ kind: "signal" }, { now }).action, "surface");
});

test("账本：同一指纹上报过一次之后转吸收，换指纹重新开始", () => {
  const ledger = new WakeLedger();
  const evidence = { kind: "signal" as const, goalRelevant: true, fingerprint: "task:1" };
  assert.equal(ledger.classify(evidence, now).action, "surface");
  const second = ledger.classify(evidence, now + 1);
  assert.equal(second.action, "absorb");
  assert.equal(second.absorbedBy, "duplicate");
  assert.equal(ledger.classify({ ...evidence, fingerprint: "task:2" }, now + 2).action, "surface");
});

test("账本：楔入计数会累加，reset 后清空", () => {
  const ledger = new WakeLedger({ wedgeLimit: 2 });
  const evidence = { kind: "stale" as const, positiveExecution: true, fingerprint: "w:1" };
  assert.equal(ledger.classify(evidence, now).action, "absorb");
  assert.equal(ledger.classify(evidence, now + 1).action, "absorb");
  assert.equal(ledger.absorbedCount("w:1"), 2);
  const escalated = ledger.classify(evidence, now + 2);
  assert.equal(escalated.action, "surface");
  ledger.reset();
  assert.equal(ledger.absorbedCount("w:1"), 0);
});
