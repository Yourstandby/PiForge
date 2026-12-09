import test from "node:test";
import assert from "node:assert/strict";
import { degradationAlert, summarizeTurns, type TurnSample } from "./collab-metrics.ts";

function turn(over: Partial<TurnSample> = {}): TurnSample {
  return { mode: "collab", startedAt: 0, endedAt: 1000, seatHandoffs: 1, directorWrites: 0, ...over };
}

test("没样本就不告警：第一轮还没派活很可能是真没什么可派", () => {
  const metrics = summarizeTurns([]);
  assert.equal(metrics.turns, 0);
  assert.equal(metrics.seatShare, 0);
  assert.equal(degradationAlert(metrics), null);
});

test("席位参与率与 solo 占比分开算（两个不同的退化方向）", () => {
  const metrics = summarizeTurns([
    turn(),
    turn(),
    turn({ mode: "solo", seatHandoffs: 0 }),
  ]);
  assert.equal(metrics.turns, 3);
  assert.equal(metrics.seatShare, 0.67);
  assert.equal(metrics.soloShare, 0.33);
});

test("墙钟中位数：偶数个取中间两个的平均", () => {
  const metrics = summarizeTurns([
    turn({ startedAt: 0, endedAt: 100 }),
    turn({ startedAt: 0, endedAt: 300 }),
    turn({ startedAt: 0, endedAt: 200 }),
    turn({ startedAt: 0, endedAt: 400 }),
  ]);
  assert.equal(metrics.medianWallMs.collab, 250);
});

test("Director 自己写过文件：先报权限漏了，别的指标都不看了", () => {
  const metrics = summarizeTurns([turn({ directorWrites: 2 }), turn(), turn(), turn(), turn()]);
  assert.equal(metrics.policyLeaks, 1);
  const alert = degradationAlert(metrics);
  assert.equal(alert?.reason, "policy-leak");
});

test("连续 5 轮一次没派出去 = 回到初始故障", () => {
  const samples = Array.from({ length: 5 }, () => turn({ seatHandoffs: 0 }));
  const alert = degradationAlert(summarizeTurns(samples));
  assert.equal(alert?.reason, "single-agent");
  assert.match(alert!.detail, /退化成单 Agent/);
});

test("4 轮没派活还不告警：样本太少，别制造噪声", () => {
  const samples = Array.from({ length: 4 }, () => turn({ seatHandoffs: 0 }));
  assert.equal(degradationAlert(summarizeTurns(samples)), null);
});
