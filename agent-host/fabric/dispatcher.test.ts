import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FabricDispatcher, type FabricRemoteRunner } from "./dispatcher.ts";
import { createIdentity } from "./pairing.ts";
import { savePeer, setPeerStorePathForTest } from "./peer-store.ts";
import type { FabricLink } from "./transport.ts";
import { TaskLedger } from "./dispatch.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-dispatcher-"));
  setPeerStorePathForTest(join(dir, "fabric", "peers.json"));
  return {
    dir,
    cleanup: () => {
      setPeerStorePathForTest(null);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const PEER_A = "0123456789abcdef";
const PEER_B = "fedcba9876543210";

function registerPeer(nodeId: string, name: string, grants: "read-only" | "workspace-rw" | "workspace-rw+bash" = "workspace-rw+bash") {
  savePeer("/unused", {
    nodeId,
    name,
    address: "127.0.0.1",
    port: 7_788,
    grants,
    features: ["fabric.task.v1"],
    appVersion: "0.12.5",
  });
}

/** 内存链路：把 dispatcher 的方法直连到另一端，测的是调度逻辑而不是 socket。 */
function fakeLink(
  nodeId: string,
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  state = { connected: true },
): FabricLink {
  return {
    nodeId,
    features: ["fabric.task.v1"],
    appVersion: "0.12.5",
    get connected() {
      return state.connected;
    },
    call: (method, params = {}) => handler(method, params),
    send: () => undefined,
    onEvent: () => () => undefined,
    close: () => {
      state.connected = false;
    },
  };
}

function makeRunner(calls: { prompt: string; grant: string; tools: readonly string[] }[]): FabricRemoteRunner {
  return {
    async run(input) {
      calls.push({ prompt: input.prompt, grant: input.grant, tools: input.tools });
      return { summary: "done by remote", files: ["a.ts"], exitCode: 0, result: Buffer.from("result-bytes") };
    },
  };
}

const idleStatus = { online: true, queueDepth: 0, hbAgeMs: 100, labels: ["build"] };

test("短活留在本地：不派、也不建链", async () => {
  const env = setup();
  try {
    registerPeer(PEER_B, "机-B");
    let connected = false;
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () => {
        connected = true;
        return fakeLink(PEER_B, async () => idleStatus);
      },
    });
    const result = await dispatcher.submit({ prompt: "ls", estimatedMs: 2_000, deadlineClass: "quick" });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "E_LOCAL_FASTER");
    assert.equal(connected, false);
  } finally {
    env.cleanup();
  }
});

test("自动派发：选中带标签的空闲机器，记账为 accepted，输入走 artifact", async () => {
  const env = setup();
  try {
    registerPeer(PEER_B, "机-B");
    const handed: Record<string, unknown>[] = [];
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () =>
        fakeLink(PEER_B, async (method, params) => {
          if (method === "peer.status") return idleStatus;
          if (method === "task.submit") {
            handed.push(params);
            return { accepted: true, state: "running" };
          }
          return {};
        }),
    });
    const result = await dispatcher.submit({
      prompt: "跑一遍完整构建",
      labels: ["build"],
      estimatedMs: 300_000,
      deadlineClass: "build",
      input: Buffer.from("上下文"),
      workspaceHint: "yourstandby",
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.peerId, PEER_B);
    const record = dispatcher.outbound.get(result.taskId);
    assert.equal(record?.state, "accepted");
    assert.ok(record?.inputRef?.sha256);
    assert.equal(handed.length, 1);
    assert.equal(handed[0].prompt, "跑一遍完整构建");
    assert.deepEqual(handed[0].inputRef, record?.inputRef);
  } finally {
    env.cleanup();
  }
});

test("对端在忙 / 离线时不派，返回可读原因", async () => {
  const env = setup();
  try {
    registerPeer(PEER_B, "机-B");
    const busy = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () => fakeLink(PEER_B, async () => ({ ...idleStatus, queueDepth: 3 })),
    });
    const busyResult = await busy.submit({ prompt: "跑构建", estimatedMs: 120_000, deadlineClass: "build" });
    assert.equal(busyResult.ok === false && busyResult.code, "E_PEER_BUSY");

    const offline = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () => {
        throw new Error("connect refused");
      },
    });
    const offlineResult = await offline.submit({ prompt: "跑构建", estimatedMs: 120_000, deadlineClass: "build" });
    assert.equal(offlineResult.ok === false && offlineResult.code, "E_PEER_OFFLINE");
  } finally {
    env.cleanup();
  }
});

test("B 侧执行：runner 拿到 prompt/档位/工具，结果回流为 done 且产物可读", async () => {
  const env = setup();
  try {
    const calls: { prompt: string; grant: string; tools: readonly string[] }[] = [];
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      runner: makeRunner(calls),
    });
    const accepted = (await dispatcher.handleInbound(
      "task.submit",
      { taskId: "aaaaaaaaaaaaaaaa", prompt: "改掉这个 bug", deadlineClass: "build", grant: "workspace-rw" },
      { nodeId: PEER_A, grants: "workspace-rw" },
    )) as Record<string, unknown>;
    assert.equal(accepted.accepted, true);
    assert.deepEqual(calls.length, 1);
    assert.equal(calls[0].prompt, "改掉这个 bug");
    assert.equal(calls[0].grant, "workspace-rw");
    assert.deepEqual(calls[0].tools, ["edit", "find", "grep", "ls", "read", "write"]);
    await waitFor(() => dispatcher.inbound.get("aaaaaaaaaaaaaaaa")?.state === "done", 2_000);
    const record = dispatcher.inbound.get("aaaaaaaaaaaaaaaa");
    assert.equal(record?.summary, "done by remote");
    assert.deepEqual(record?.files, ["a.ts"]);
    assert.ok(record?.resultRef);
    assert.equal(dispatcher.artifacts.read(record!.resultRef!).toString(), "result-bytes");
  } finally {
    env.cleanup();
  }
});

test("幂等：同一个 taskId 重发不会跑第二遍（重连重发是常态）", async () => {
  const env = setup();
  try {
    const calls: { prompt: string; grant: string; tools: readonly string[] }[] = [];
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      runner: makeRunner(calls),
    });
    const params = { taskId: "bbbbbbbbbbbbbbbb", prompt: "重复的活", deadlineClass: "build" };
    await dispatcher.handleInbound("task.submit", params, { nodeId: PEER_A, grants: "workspace-rw" });
    const second = (await dispatcher.handleInbound("task.submit", params, {
      nodeId: PEER_A,
      grants: "workspace-rw",
    })) as Record<string, unknown>;
    assert.equal(second.idempotent, true);
    await waitFor(() => dispatcher.inbound.get("bbbbbbbbbbbbbbbb")?.state === "done", 2_000);
    assert.equal(calls.length, 1);
  } finally {
    env.cleanup();
  }
});

test("没有 runner 的 Host 明确拒绝远程任务，不会假装接了", async () => {
  const env = setup();
  try {
    const dispatcher = new FabricDispatcher({ agentDir: env.dir, identity: createIdentity() });
    await assert.rejects(
      () =>
        dispatcher.handleInbound(
          "task.submit",
          { taskId: "cccccccccccccccc", prompt: "x", deadlineClass: "quick" },
          { nodeId: PEER_A, grants: "workspace-rw" },
        ),
      /E_UNSUPPORTED/,
    );
    assert.equal(dispatcher.inbound.get("cccccccccccccccc")?.state, "failed");
  } finally {
    env.cleanup();
  }
});

test("断线对账：对端已做完就直接取回 done，绝不重跑", async () => {
  const env = setup();
  try {
    registerPeer(PEER_B, "机-B");
    let submitted = 0;
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () =>
        fakeLink(PEER_B, async (method) => {
          if (method === "peer.status") return idleStatus;
          if (method === "task.submit") {
            submitted += 1;
            return { accepted: true };
          }
          if (method === "task.status") return { state: "done", summary: "远程干完了", files: ["b.ts"] };
          return {};
        }),
    });
    const result = await dispatcher.submit({ prompt: "长活", estimatedMs: 200_000, deadlineClass: "build" });
    assert.equal(result.ok, true);
    const reconciled = await dispatcher.reconcile();
    assert.equal(reconciled.done.length, 1);
    assert.equal(submitted, 1);
    assert.equal(dispatcher.outbound.get(reconciled.done[0])?.summary, "远程干完了");
  } finally {
    env.cleanup();
  }
});

test("B 侧拒绝未知方法与坏参数", async () => {
  const env = setup();
  try {
    const dispatcher = new FabricDispatcher({ agentDir: env.dir, identity: createIdentity() });
    await assert.rejects(() => dispatcher.handleInbound("task.evil", {}, { nodeId: PEER_A, grants: "read-only" }));
    await assert.rejects(() =>
      dispatcher.handleInbound(
        "task.submit",
        { taskId: "not-hex", prompt: "x", deadlineClass: "quick" },
        { nodeId: PEER_A, grants: "read-only" },
      ),
    );
    assert.deepEqual(await dispatcher.handleInbound("task.status", { taskId: "dddddddddddddddd" }), {
      state: "unknown",
    });
    const ledger = new TaskLedger(env.dir, "inbound");
    assert.deepEqual(ledger.list(), []);
  } finally {
    env.cleanup();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
test("续跑：sessionId 落台账，followup 带 parentTaskId/attempt 发到同一台机器", async () => {
  const env = setup();
  try {
    savePeer("/unused", {
      nodeId: PEER_B,
      name: "机-B",
      address: "127.0.0.1",
      port: 7_788,
      grants: "workspace-rw+bash",
      features: ["fabric.task.v1", "fabric.continue.v1"],
      appVersion: "0.12.5",
    });
    const frames: { method: string; params: Record<string, unknown> }[] = [];
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () =>
        fakeLink(PEER_B, async (method, params) => {
          frames.push({ method, params });
          if (method === "peer.status") return idleStatus;
          if (method === "task.submit" || method === "task.followup") {
            return { accepted: true, state: "running" };
          }
          return {};
        }),
    });
    const first = await dispatcher.submit({
      prompt: "跑一遍完整构建",
      labels: ["build"],
      estimatedMs: 300_000,
      deadlineClass: "build",
      continuable: true,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.match(first.sessionId ?? "", /^[0-9a-f]{16}$/);
    const submitFrame = frames.find((frame) => frame.method === "task.submit");
    assert.equal(submitFrame?.params.continuable, true);
    assert.equal(submitFrame?.params.sessionId, first.sessionId);

    const second = await dispatcher.followup({ sessionId: first.sessionId ?? "", prompt: "再补一个测试" });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.attempt, 1);
    const followFrame = frames.find((frame) => frame.method === "task.followup");
    assert.equal(followFrame?.params.sessionId, first.sessionId);
    assert.equal(followFrame?.params.parentTaskId, first.taskId);
    assert.equal(followFrame?.params.attempt, 1);
    const record = dispatcher.outbound.get(second.taskId);
    assert.equal(record?.parentTaskId, first.taskId);
    assert.equal(record?.attempt, 1);
    assert.equal(record?.sessionId, first.sessionId);

    const third = await dispatcher.followup({ sessionId: first.sessionId ?? "", prompt: "再补一个测试" });
    assert.equal(third.ok, true);
    if (!third.ok) return;
    assert.equal(third.attempt, 2);
    assert.notEqual(third.taskId, second.taskId, "同一句话第 N 次续跑必须是不同的 taskId");
  } finally {
    env.cleanup();
  }
});

test("对端不支持续跑：派活降级为一次性，followup 明确拒绝", async () => {
  const env = setup();
  try {
    registerPeer(PEER_B, "机-B");
    const dispatcher = new FabricDispatcher({
      agentDir: env.dir,
      identity: createIdentity(),
      connect: async () =>
        fakeLink(PEER_B, async (method) => {
          if (method === "peer.status") return idleStatus;
          return { accepted: true, state: "running" };
        }),
    });
    const result = await dispatcher.submit({
      prompt: "跑一遍完整构建",
      labels: ["build"],
      estimatedMs: 300_000,
      deadlineClass: "build",
      continuable: true,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.sessionId, undefined, "老对端必须自动降级成一次性任务");

    // 手工造一条带会话的台账：对端没有 continue 能力位时，续跑必须拒绝而不是静默丢掉。
    dispatcher.outbound.create({
      taskId: "abababababababab",
      peerId: PEER_B,
      deadlineClass: "build",
      prompt: "老任务",
      sessionId: "cdcdcdcdcdcdcdcd",
      now: Date.now(),
    });
    const follow = await dispatcher.followup({ sessionId: "cdcdcdcdcdcdcdcd", prompt: "再来一轮" });
    assert.equal(follow.ok === false && follow.code, "E_UNSUPPORTED");
  } finally {
    env.cleanup();
  }
});

test("入站续跑：会话不存在回 E_NO_SESSION，存在则跑完落 done", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-inbound-followup-"));
  setPeerStorePathForTest(join(dir, "fabric", "peers.json"));
  try {
    const continued: string[] = [];
    const runner: FabricRemoteRunner = {
      run: async () => ({ summary: "first" }),
      continue: async (input) => {
        continued.push(input.sessionId + ":" + input.prompt);
        return { summary: "second round done", files: ["b.ts"] };
      },
      hasSession: (sessionId) => sessionId === "eeeeeeeeeeeeeeee",
    };
    const dispatcher = new FabricDispatcher({ agentDir: dir, identity: createIdentity(), runner });
    await assert.rejects(
      () =>
        dispatcher.handleInbound(
          "task.followup",
          { taskId: "ffffffffffffffff", sessionId: "9999999999999999", prompt: "继续", deadlineClass: "build" },
          { nodeId: PEER_A, grants: "workspace-rw" },
        ),
      /E_NO_SESSION/,
    );
    await dispatcher.handleInbound(
      "task.followup",
      { taskId: "fffffffffffffffe", sessionId: "eeeeeeeeeeeeeeee", prompt: "继续", deadlineClass: "build", attempt: 1 },
      { nodeId: PEER_A, grants: "workspace-rw" },
    );
    const startedAt = Date.now();
    while (dispatcher.inbound.get("fffffffffffffffe")?.state !== "done") {
      if (Date.now() - startedAt > 3_000) throw new Error("续跑没有落到 done");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(continued, ["eeeeeeeeeeeeeeee:继续"]);
    const record = dispatcher.inbound.get("fffffffffffffffe");
    assert.equal(record?.summary, "second round done");
    assert.equal(record?.sessionId, "eeeeeeeeeeeeeeee");
    assert.equal(record?.attempt, 1);
  } finally {
    setPeerStorePathForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
