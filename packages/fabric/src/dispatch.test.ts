import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PEER_MAX_QUEUE,
  REMOTE_MIN_ESTIMATE_MS,
  TaskLedger,
  choosePeer,
  isTerminalState,
  taskIdFor,
} from "./dispatch.ts";

function peer(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "0123456789abcdef",
    name: "机-A",
    online: true,
    hbAgeMs: 1_000,
    queueDepth: PEER_MAX_QUEUE,
    labels: ["build"],
    grants: "workspace-rw+bash" as const,
    ...overrides,
  };
}

const need = { labels: ["build"], estimatedMs: REMOTE_MIN_ESTIMATE_MS };

test("短活留在本地：跨机往返比本地跑还贵", () => {
  const decision = choosePeer([peer()], { labels: [], estimatedMs: 3_000 });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.code, "E_LOCAL_FASTER");
});

test("没有已配对机器 / 全离线 / 缺标签 / 在忙 各自给出可读原因", () => {
  const noPeers = choosePeer([], need);
  assert.equal(noPeers.ok === false && noPeers.code, "E_NO_PEERS");
  const offline = choosePeer([peer({ online: false })], need);
  assert.equal(offline.ok === false && offline.code, "E_PEER_OFFLINE");
  const stale = choosePeer([peer({ hbAgeMs: 30_000 })], need);
  assert.equal(stale.ok === false && stale.code, "E_PEER_OFFLINE");
  const noLabel = choosePeer([peer({ labels: ["gpu"] })], need);
  assert.equal(noLabel.ok === false && noLabel.code, "E_NO_LABEL");
  const busy = choosePeer([peer({ queueDepth: PEER_MAX_QUEUE + 1 })], need);
  assert.equal(busy.ok === false && busy.code, "E_PEER_BUSY");
});

test("档位不够不派，权限不能拿标签抵", () => {
  const decision = choosePeer([peer({ grants: "read-only" })], { ...need, grant: "workspace-rw" });
  assert.equal(decision.ok === false && decision.code, "E_GRANT_TOO_LOW");
});

test("多个候选按队列深度、心跳、名字排序，可复现", () => {
  const decision = choosePeer(
    [
      peer({ nodeId: "1111111111111111", name: "慢", hbAgeMs: 4_000 }),
      peer({ nodeId: "2222222222222222", name: "快", hbAgeMs: 200 }),
      peer({ nodeId: "3333333333333333", name: "更慢", hbAgeMs: 3_000 }),
    ],
    need,
  );
  assert.equal(decision.ok, true);
  assert.equal(decision.ok === true && decision.peerId, "2222222222222222");
  assert.equal(decision.considered, 3);
});

function ledgerSetup() {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-tasks-"));
  return {
    dir,
    ledger: new TaskLedger(dir, "outbound"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("任务 id 内容寻址：同一份任务重复派发只有一个 id", () => {
  const a = taskIdFor({ prompt: "跑构建", deadlineClass: "build" });
  const b = taskIdFor({ prompt: "跑构建", deadlineClass: "build" });
  const c = taskIdFor({ prompt: "跑构建", deadlineClass: "long" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
});

test("台账落盘：create 幂等、状态推进、终态不可回退", () => {
  const env = ledgerSetup();
  try {
    const taskId = taskIdFor({ prompt: "跑构建", deadlineClass: "build" });
    const created = env.ledger.create({ taskId, peerId: "0123456789abcdef", deadlineClass: "build", now: 1_000 });
    assert.equal(created.state, "submitted");
    assert.equal(created.deadlineAt, 1_000 + 600_000);
    const again = env.ledger.create({ taskId, peerId: "ffffffffffffffff", deadlineClass: "quick", now: 2_000 });
    assert.equal(again.peerId, "0123456789abcdef");
    assert.equal(again.deadlineClass, "build");

    env.ledger.update(taskId, { state: "accepted" }, 3_000);
    const running = env.ledger.update(taskId, { state: "running" }, 4_000);
    assert.equal(running.startedAt, 4_000);
    const done = env.ledger.update(taskId, { state: "done", exitCode: 0, summary: "ok" }, 5_000);
    assert.equal(done.finishedAt, 5_000);
    assert.equal(isTerminalState(done.state), true);
    assert.throws(() => env.ledger.update(taskId, { state: "running" }, 6_000));
  } finally {
    env.cleanup();
  }
});

test("对账：超过 deadline 才判 lost，未到 deadline 不动", () => {
  const env = ledgerSetup();
  try {
    const quick = taskIdFor({ prompt: "quick", deadlineClass: "quick" });
    env.ledger.create({ taskId: quick, peerId: "0123456789abcdef", deadlineClass: "quick", now: 1_000 });
    assert.deepEqual(env.ledger.reconcile(1_000 + 59_000).lost, []);
    assert.deepEqual(env.ledger.reconcile(1_000 + 61_000).lost, [quick]);
    assert.equal(env.ledger.get(quick)?.state, "lost");

    const done = taskIdFor({ prompt: "done", deadlineClass: "quick" });
    env.ledger.create({ taskId: done, peerId: "0123456789abcdef", deadlineClass: "quick", now: 1_000 });
    env.ledger.update(done, { state: "done" }, 2_000);
    assert.deepEqual(env.ledger.reconcile(9_999_999).lost, []);
  } finally {
    env.cleanup();
  }
});

test("references 汇总被引用的对象，供 artifact TTL 区分有主无主", () => {
  const env = ledgerSetup();
  try {
    const taskId = taskIdFor({ prompt: "带产物", deadlineClass: "build" });
    const input = { sha256: "a".repeat(64), len: 10, kind: "input" as const };
    const result = { sha256: "b".repeat(64), len: 20, kind: "result" as const };
    env.ledger.create({ taskId, peerId: "0123456789abcdef", deadlineClass: "build", inputRef: input });
    env.ledger.update(taskId, { state: "done", resultRef: result });
    assert.deepEqual(env.ledger.references().sort(), [input.sha256, result.sha256]);
  } finally {
    env.cleanup();
  }
});

test("落盘文件坏掉时当作不存在，不炸整个列表", () => {
  const env = ledgerSetup();
  try {
    const good = taskIdFor({ prompt: "good", deadlineClass: "quick" });
    env.ledger.create({ taskId: good, peerId: "0123456789abcdef", deadlineClass: "quick" });
    writeFileSync(join(env.dir, "fabric", "tasks", "outbound", "ffffffffffffffff.json"), "{坏", "utf8");
    assert.deepEqual(
      env.ledger.list().map((record) => record.taskId),
      [good],
    );
  } finally {
    env.cleanup();
  }
});
