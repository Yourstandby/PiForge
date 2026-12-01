import test from "node:test";
import assert from "node:assert/strict";
import {
  PEER_MAX_QUEUE,
  REMOTE_MIN_ESTIMATE_MS,
  choosePeer,
  describeChoice,
  scorePeer,
} from "./dispatch.ts";

function peer(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "0123456789abcdef",
    name: "机-A",
    online: true,
    hbAgeMs: 500,
    queueDepth: 0,
    labels: ["build"],
    grants: "workspace-rw+bash" as const,
    cpuLoad: 0.1,
    historyP50Ms: 120_000,
    ...overrides,
  };
}

const need = { labels: ["build"], estimatedMs: REMOTE_MIN_ESTIMATE_MS };

test("打分：队列最贵，负载次之，历史耗时再次", () => {
  const idle = peer({ queueDepth: 0, cpuLoad: 0.9, historyP50Ms: 900_000 });
  const busy = peer({ queueDepth: PEER_MAX_QUEUE, cpuLoad: 0.01, historyP50Ms: 60_000 });
  assert.ok(scorePeer(idle) < scorePeer(busy));
  const slowCpu = peer({ cpuLoad: 0.8, historyP50Ms: 60_000 });
  const fastCpu = peer({ cpuLoad: 0.1, historyP50Ms: 60_000 });
  assert.ok(scorePeer(fastCpu) < scorePeer(slowCpu));
  const veteran = peer({ cpuLoad: 0.1, historyP50Ms: 60_000 });
  const rookie = peer({ cpuLoad: 0.1, historyP50Ms: null });
  assert.ok(scorePeer(veteran) < scorePeer(rookie));
});

test("没上报负载按中性算，不会被当成最闲也不会被罚死", () => {
  const unknown = scorePeer(peer({ cpuLoad: null }));
  const neutral = scorePeer(peer({ cpuLoad: 0.5 }));
  assert.equal(unknown, neutral);
});

test("队列没超过上限仍然可派；超了才报忙", () => {
  const withinLimit = choosePeer([peer({ queueDepth: PEER_MAX_QUEUE })], need);
  assert.equal(withinLimit.ok, true);
  const overLimit = choosePeer([peer({ queueDepth: PEER_MAX_QUEUE + 1 })], need);
  assert.equal(overLimit.ok === false && overLimit.code, "E_PEER_BUSY");
});

test("钉住的机器直接选中，哪怕它更忙、更慢", () => {
  const pinned = peer({ nodeId: "aaaaaaaaaaaaaaaa", name: "钉住的", queueDepth: PEER_MAX_QUEUE, cpuLoad: 0.95 });
  const better = peer({ nodeId: "bbbbbbbbbbbbbbbb", name: "更闲的", queueDepth: 0 });
  const decision = choosePeer([pinned, better], { ...need, pin: "aaaaaaaaaaaaaaaa" });
  assert.equal(decision.ok, true);
  assert.equal(decision.ok === true && decision.peerId, "aaaaaaaaaaaaaaaa");
});

test("钉住的机器不可用（离线/缺标签）时回落到打分，不硬失败", () => {
  const offline = peer({ nodeId: "aaaaaaaaaaaaaaaa", online: false });
  const better = peer({ nodeId: "bbbbbbbbbbbbbbbb", name: "更闲的" });
  const decision = choosePeer([offline, better], { ...need, pin: "aaaaaaaaaaaaaaaa" });
  assert.equal(decision.ok, true);
  assert.equal(decision.ok === true && decision.peerId, "bbbbbbbbbbbbbbbb");
});

test("理由是人话，带队列与负载", () => {
  const reason = describeChoice(peer({ name: "机-B", queueDepth: 1, cpuLoad: 0.25 }), 123);
  assert.match(reason, /机-B/);
  assert.match(reason, /队列 1/);
  assert.match(reason, /负载 25%/);
});
