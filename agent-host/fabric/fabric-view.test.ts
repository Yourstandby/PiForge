import test from "node:test";
import assert from "node:assert/strict";
import {
  buildInboundRows,
  buildPeerRows,
  buildTaskRows,
  formatRelative,
  summarize,
} from "./fabric-view.ts";
import type { FabricPeer } from "../../contract/domains/fabric.ts";
import type { TaskRecord } from "./dispatch.ts";

const NOW = 1_700_000_000_000;

function peer(overrides: Partial<FabricPeer> = {}): FabricPeer {
  return {
    nodeId: "0123456789abcdef",
    name: "机-B",
    address: "192.168.1.20",
    port: 7788,
    grants: "workspace-rw+bash",
    features: ["fabric.task.v1"],
    appVersion: "0.12.5",
    pairedAt: NOW - 60_000,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 60_000,
    lastSeenAt: NOW - 120_000,
    ...overrides,
  };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: "aaaaaaaaaaaaaaaa",
    direction: "outbound",
    peerId: "0123456789abcdef",
    state: "running",
    deadlineClass: "build",
    deadlineAt: NOW + 600_000,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    startedAt: NOW - 50_000,
    finishedAt: null,
    inputRef: null,
    resultRef: null,
    diffRef: null,
    workspaceHint: "",
    prompt: "",
    workspaceCwd: "",
    summary: "",
    progress: "",
    progressCode: "",
    progressParams: null,
    progressAt: null,
    files: [],
    exitCode: null,
    error: null,
    pid: null,
    sessionId: "",
    parentTaskId: null,
    attempt: 0,
    ...overrides,
  };
}

test("在线判定用 5s 心跳阈值，和选机规则保持一致", () => {
  const rows = buildPeerRows(
    [peer()],
    [{ nodeId: "0123456789abcdef", online: true, queueDepth: 0, hbAgeMs: 4_999, labels: ["build"] }],
    NOW,
  );
  assert.equal(rows[0].online, true);
  const stale = buildPeerRows(
    [peer()],
    [{ nodeId: "0123456789abcdef", online: true, queueDepth: 0, hbAgeMs: 5_001, labels: [] }],
    NOW,
  );
  assert.equal(stale[0].online, false);
  const missing = buildPeerRows([peer()], [], NOW);
  assert.equal(missing[0].online, false);
  assert.equal(missing[0].queueDepth, null);
});

test("档位给到人话说法，未知档位降为只读", () => {
  const rows = buildPeerRows([peer({ grants: "unknown" as never })], [], NOW);
  assert.equal(rows[0].grants, "read-only");
  assert.equal(rows[0].grantsLabel, "只读");
  assert.equal(rows[0].endpoint, "192.168.1.20:7788");
  assert.equal(rows[0].shortId, "012345");
});

test("任务行：剩余时间、超时标记、终态不再倒计时", () => {
  const rows = buildTaskRows([task()], NOW);
  assert.equal(rows[0].remainingMs, 600_000);
  assert.equal(rows[0].overdue, false);
  assert.equal(rows[0].stateLabel, "执行中");

  const overdue = buildTaskRows([task({ deadlineAt: NOW - 1 })], NOW);
  assert.equal(overdue[0].overdue, true);
  assert.equal(overdue[0].remainingMs, 0);

  const done = buildTaskRows([task({ state: "done", finishedAt: NOW - 1 })], NOW);
  assert.equal(done[0].remainingMs, null);
  assert.equal(done[0].overdue, false);
  assert.equal(done[0].stateLabel, "已完成");
});

test("相对时间：秒/分/时/天，从未见过显示 —", () => {
  assert.equal(formatRelative(null, NOW), "—");
  assert.equal(formatRelative(NOW - 3_000, NOW), "3 秒前");
  assert.equal(formatRelative(NOW - 5 * 60_000, NOW), "5 分钟前");
  assert.equal(formatRelative(NOW - 3 * 3_600_000, NOW), "3 小时前");
  assert.equal(formatRelative(NOW - 2 * 86_400_000, NOW), "2 天前");
  assert.equal(formatRelative(NOW + 5_000, NOW), "刚刚");
});

test("汇总：在线数、在跑数、需要人管的数", () => {
  const peerRows = buildPeerRows(
    [peer(), peer({ nodeId: "fedcba9876543210", name: "机-C" })],
    [{ nodeId: "0123456789abcdef", online: true, queueDepth: 0, hbAgeMs: 100, labels: [] }],
    NOW,
  );
  const taskRows = buildTaskRows(
    [task(), task({ taskId: "bbbbbbbbbbbbbbbb", state: "failed" }), task({ taskId: "cccccccccccccccc", deadlineAt: NOW - 5 })],
    NOW,
  );
  // running 把「已接收 + 执行中」都算上：面板上它们都还在跑；第三个超时任务也仍在 running 态。
  assert.deepEqual(summarize(peerRows, taskRows), { peers: 2, online: 1, running: 2, needsAttention: 2 });
});

test("分组排序：需要处理的置顶，终态沉底，组内按最近更新", () => {
  const rows = buildTaskRows(
    [
      task({ taskId: "1111111111111111", state: "done", updatedAt: NOW - 10_000 }),
      task({ taskId: "2222222222222222", state: "failed", updatedAt: NOW - 90_000 }),
      task({ taskId: "3333333333333333", state: "running", updatedAt: NOW - 20_000 }),
    ],
    NOW,
  );
  assert.deepEqual(
    rows.map((row) => row.group),
    ["attention", "active", "ended"],
  );
  assert.equal(rows[0].taskId, "2222222222222222");
});

test("失败卡：带出原因与耗时，没有 diffRef 就不给「查看改动」", () => {
  const [row] = buildTaskRows(
    [task({ state: "failed", finishedAt: NOW - 20_000, error: "boom" })],
    NOW,
  );
  assert.equal(row.hasDiff, false);
  assert.equal(row.error, "boom");
  assert.deepEqual(row.timing, { kind: "finished", at: NOW - 20_000, durationMs: 30_000 });
});

test("入站行：对端名字、工作目录都在，只有非终态才可中断", () => {
  const rows = buildInboundRows(
    [
      task({ direction: "inbound", state: "running", workspaceCwd: "/tmp/wt" }),
      task({ taskId: "bbbbbbbbbbbbbbbb", direction: "inbound", state: "done" }),
    ],
    [peer()],
    NOW,
  );
  assert.equal(rows[0].workspaceCwd, "/tmp/wt");
  assert.equal(rows[0].peerName, "机-B");
  assert.equal(rows[0].cancellable, true);
  assert.equal(rows[1].cancellable, false);
});
