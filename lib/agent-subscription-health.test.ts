import test from "node:test";
import assert from "node:assert/strict";
import { AGENT_RESYNC_COOLDOWN_MS, evaluateAgentResume } from "./agent-subscription-health.ts";

test("host 还在产出而本地一条都没跟上 → 从本地最后一条之后重建", () => {
  const plan = evaluateAgentResume({ hostStreamSeq: 12, hostDeliveredSeq: 0, listenerSeq: 0, now: 1000 });
  assert.deepEqual(plan, { fromSeq: 1, reason: "behind" });
});

test("水位虚高（host 说送达过、本地没收到）单独标记出来", () => {
  const plan = evaluateAgentResume({ hostStreamSeq: 12, hostDeliveredSeq: 12, listenerSeq: 3, now: 1000 });
  assert.deepEqual(plan, { fromSeq: 4, reason: "watermark" });
});

test("追上之后不重建", () => {
  assert.equal(evaluateAgentResume({ hostStreamSeq: 12, hostDeliveredSeq: 12, listenerSeq: 12, now: 1000 }), null);
});

test("host 流里还没有事件时绝不重建（正常开局）", () => {
  assert.equal(evaluateAgentResume({ hostStreamSeq: 0, listenerSeq: 0, now: 1000 }), null);
  assert.equal(evaluateAgentResume({ listenerSeq: 0, now: 1000 }), null);
});

test("冷却期内不重复重建（避免流式过程中反复拆订阅）", () => {
  const plan = evaluateAgentResume({
    hostStreamSeq: 12,
    listenerSeq: 1,
    lastResyncAt: 1000,
    now: 1000 + AGENT_RESYNC_COOLDOWN_MS - 1,
  });
  assert.equal(plan, null);
  const after = evaluateAgentResume({
    hostStreamSeq: 12,
    listenerSeq: 1,
    lastResyncAt: 1000,
    now: 1000 + AGENT_RESYNC_COOLDOWN_MS,
  });
  assert.deepEqual(after, { fromSeq: 2, reason: "behind" });
});
