import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrchestratorWorkerConfig, OrchestratorWorkerMessage } from "./orchestrator-protocol.ts";
import {
  resetOrchestratorForTest,
  spawnOrchestratorTask,
  type LaunchOrchestratorWorker,
  type WorkerLaunchHandlers,
} from "./orchestrator.ts";
import { WorkerBoardClient } from "./worker-board-client.ts";
import { getCollabBoard, resetCollabBoardsForTest, setCollabBoardRootForTest } from "./collab-board.ts";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

function fakeWorktree() {
  return async <T>(
    options: { sourceCwd: string; targetCwd: string },
    operation: (worktree: {
      cwd: string;
      branchName: string;
      repoRoot: string;
      gitDir: string;
      head: string;
      branchOwnerToken: string;
    }) => T | Promise<T>,
  ): Promise<T> => {
    mkdirSync(options.targetCwd, { recursive: true });
    return operation({
      cwd: options.targetCwd,
      branchName: "piforge/test",
      repoRoot: options.sourceCwd,
      gitDir: join(options.sourceCwd, ".git", "worktrees", "fake"),
      head: "a".repeat(40),
      branchOwnerToken: "owner",
    });
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("worker 的黑板请求由 Host 分 seq 并回包（跨进程不再撞号）", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-board-ipc-"));
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = join(root, "agent");
  setCollabBoardRootForTest(join(root, "agent", "collab"));
  resetCollabBoardsForTest();
  resetOrchestratorForTest();
  let config: OrchestratorWorkerConfig | null = null;
  let handlers: WorkerLaunchHandlers | null = null;
  const sent: OrchestratorWorkerMessage[] = [];
  const launch: LaunchOrchestratorWorker = (nextConfig, nextHandlers) => {
    config = nextConfig;
    handlers = nextHandlers;
    return { pid: 777, kill: () => {}, send: (message) => sent.push(message) };
  };
  try {
    const view = await spawnOrchestratorTask(
      { cwd: "D:/repo", task: "改热路径", name: "hot-path", parentSessionId: "main-session" },
      {
        worktreeRoot: join(root, "trees"),
        authorizeTarget: async (path) => path,
        createWorktree: fakeWorktree(),
        launchWorker: launch,
      },
    );
    const captured = config as OrchestratorWorkerConfig | null;
    assert.ok(captured?.board, "worker config 必须带上黑板归属");
    assert.equal(captured.board.sessionId, "main-session");
    assert.equal(captured.board.author.id, view.id);
    assert.equal(captured.board.author.role, "worker");

    handlers!.onMessage({
      type: "board",
      requestId: "r1",
      op: "post",
      input: { kind: "claim", text: "我改 lib/ansi.ts", refs: ["lib/ansi.ts"] },
    });
    await wait(80);
    const posted = sent.find((message) => message.type === "board-result" && message.requestId === "r1");
    assert.ok(posted && posted.type === "board-result");
    assert.equal(posted.ok, true);
    assert.match(posted.text ?? "", /#1 worker\/hot-path \[claim\] 我改 lib\/ansi\.ts/);
    assert.equal(posted.head, 1);

    handlers!.onMessage({ type: "board", requestId: "r2", op: "read", input: { since: 0 } });
    await wait(80);
    const read = sent.find((message) => message.type === "board-result" && message.requestId === "r2");
    assert.ok(read && read.type === "board-result");
    assert.equal(read.ok, true);
    assert.equal(read.entries?.length, 1);
    assert.equal(read.entries?.[0].author.role, "worker");

    // Host 侧黑板看到的是同一条：跨进程写进的是父会话那块。
    const board = getCollabBoard(join(root, "agent"), "main-session");
    assert.equal(board.head, 1);
  } finally {
    resetOrchestratorForTest();
    setCollabBoardRootForTest(null);
    resetCollabBoardsForTest();
    if (previous === undefined) delete process.env[AGENT_DIR_ENV];
    else process.env[AGENT_DIR_ENV] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("租约跟着 worker 的板请求跨进程：锁落在 Host 上，不是 worker 的内存幻觉", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-board-lease-ipc-"));
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = join(root, "agent");
  setCollabBoardRootForTest(join(root, "agent", "collab"));
  resetCollabBoardsForTest();
  resetOrchestratorForTest();
  let config: OrchestratorWorkerConfig | null = null;
  let handlers: WorkerLaunchHandlers | null = null;
  const sent: OrchestratorWorkerMessage[] = [];
  const launch: LaunchOrchestratorWorker = (nextConfig, nextHandlers) => {
    config = nextConfig;
    handlers = nextHandlers;
    return { pid: 778, kill: () => {}, send: (message) => sent.push(message) };
  };
  try {
    await spawnOrchestratorTask(
      { cwd: "D:/repo", task: "改 ansi", name: "ansi", parentSessionId: "main-session" },
      {
        worktreeRoot: join(root, "trees"),
        authorizeTarget: async (path) => path,
        createWorktree: fakeWorktree(),
        launchWorker: launch,
      },
    );
    assert.ok(config && handlers);
    const post = async (requestId: string, input: Record<string, unknown>) => {
      handlers!.onMessage({ type: "board", requestId, op: "post", input });
      await wait(80);
      const frame = sent.find((message) => message.type === "board-result" && message.requestId === requestId);
      assert.ok(frame && frame.type === "board-result");
      return frame;
    };

    // 模型侧只给文件列表：租约由 Host 的写入口归一化并落盘。
    const held = await post("lease-1", { kind: "claim", text: "我改 lib/ansi.ts", lease: ["lib/ansi.ts"] });
    assert.equal(held.ok, true, held.error);
    assert.equal(held.entries?.[0]?.lease?.state, "held");
    assert.deepEqual(held.entries?.[0]?.lease?.files, ["lib/ansi.ts"]);

    // 释放也走同一条线：负号前缀只有 Host 解释，worker 不藏第二套语义。
    const released = await post("lease-2", { kind: "claim", text: "交回", lease: ["-lib/ansi.ts"] });
    assert.equal(released.ok, true, released.error);
    assert.equal(released.entries?.[0]?.lease?.state, "released");
    assert.deepEqual(released.entries?.[0]?.lease?.files, ["lib/ansi.ts"]);

    // 落盘的是 Host 那块板：重启回放能救回同一条租约（见 collab-board-lease 的回放用例）。
    const board = getCollabBoard(join(root, "agent"), "main-session");
    assert.equal(board.read({ since: 0 }).entries.at(-1)?.lease?.state, "released");
  } finally {
    resetOrchestratorForTest();
    setCollabBoardRootForTest(null);
    resetCollabBoardsForTest();
    if (previous === undefined) delete process.env[AGENT_DIR_ENV];
    else process.env[AGENT_DIR_ENV] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("读一块还空着的黑板也会回一帧，worker 不会退化成空等", async () => {
  const root = mkdtempSync(join(tmpdir(), "piforge-board-ipc2-"));
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = join(root, "agent");
  resetOrchestratorForTest();
  let handlers: WorkerLaunchHandlers | null = null;
  const sent: OrchestratorWorkerMessage[] = [];
  try {
    await spawnOrchestratorTask(
      { cwd: "D:/repo", task: "t", name: "w", parentSessionId: "main" },
      {
        worktreeRoot: join(root, "trees"),
        authorizeTarget: async (path) => path,
        createWorktree: fakeWorktree(),
        launchWorker: (_config, nextHandlers) => {
          handlers = nextHandlers;
          return {
            pid: 1,
            kill: () => {},
            send: (message) => sent.push(message),
          };
        },
      },
    );
    handlers!.onMessage({ type: "board", requestId: "r9", op: "read", input: {} });
    await wait(40);
    const reply = sent.find((message) => message.type === "board-result" && message.requestId === "r9");
    assert.ok(reply && reply.type === "board-result");
    assert.equal(reply.ok, true);
  } finally {
    resetOrchestratorForTest();
    if (previous === undefined) delete process.env[AGENT_DIR_ENV];
    else process.env[AGENT_DIR_ENV] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker 侧客户端：发帧 → settle 结算；超时与 rejectAll 都以错误收场", async () => {
  const frames: Array<{ requestId: string; op: string; input: Record<string, unknown> }> = [];
  const client = new WorkerBoardClient((frame) => frames.push(frame), { timeoutMs: 20 });

  const pending = client.request("post", { text: "x" });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].op, "post");
  assert.equal(client.pendingCount, 1);
  client.settle({
    type: "board-result",
    requestId: frames[0].requestId,
    ok: true,
    text: "posted #1",
    head: 1,
    entries: [],
  });
  assert.deepEqual(await pending, { text: "posted #1", head: 1, entries: [] });
  assert.equal(client.pendingCount, 0);

  // 迟到的应答直接丢弃，不抛错
  client.settle({ type: "board-result", requestId: "board-999", ok: true });

  await assert.rejects(client.request("read", {}), /timed out after 20ms/);
  assert.equal(client.pendingCount, 0);

  const rejected = client.request("read", {});
  client.rejectAll("worker finished");
  await assert.rejects(rejected, /worker finished/);

  assert.equal((client as unknown as { pendingCount: number }).pendingCount, 0);
});
