/**
 * 远端通道（worker → Host）的契约：**租约字段必须原样到达 Host**。
 *
 * board-transport 只是 `input: Record<string, unknown>` 的转发插头，正是这种"不认识的字段
 * 也照样转发"的性质让 worker 的 claim 能带锁；一旦有人在中间加字段白名单，锁就会静默消失
 * —— 在黑板上的表现是「两个 worker 同改一个文件，谁也不报错」。
 * 所以这里用真实 Host 侧执行（复刻 orchestrator.ts 的 board 分支）跑一遍，而不是打桩断言 shape。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCollabBoard, resetCollabBoardsForTest, setCollabBoardRootForTest } from "./collab-board.ts";
import type { CollabBoard } from "./collab-board.ts";
import { resetBoardScopesForTest } from "./board-scope.ts";
import { runBoardAction } from "./board-actions.ts";
import { createDesktopBoardFactory, BOARD_TOOL_NAME } from "./desktop-board-extension.ts";
import { resetRemoteBoardTransportForTest, setRemoteBoardTransport } from "./board-transport.ts";
import type { ExtensionAPI } from "./sdk-adapter.ts";

type ToolLike = {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: unknown,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }>;
};

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-board-transport-"));
  setCollabBoardRootForTest(root);
  resetCollabBoardsForTest();
  resetBoardScopesForTest();
  resetRemoteBoardTransportForTest();
  return {
    root,
    cleanup: () => {
      resetRemoteBoardTransportForTest();
      setCollabBoardRootForTest(null);
      resetCollabBoardsForTest();
      resetBoardScopesForTest();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * 复刻 orchestrator.ts 里 Host 那段 board 分支：seq 与落盘只发生在 Host，
 * worker 发来的 input 必须整包交给 runBoardAction（含 lease/steal）。
 */
function wireHost(
  root: string,
  boardId: string,
  author: { id: string; name: string },
  seen: Array<Record<string, unknown>>,
) {
  setRemoteBoardTransport(async ({ op, input }) => {
    seen.push(input);
    const result = await runBoardAction(
      getCollabBoard(root, boardId),
      { board: boardId, role: "worker", name: author.name },
      author.id,
      { ...input, action: op } as never,
    );
    return { text: result.text, head: result.details.head, entries: result.details.entries };
  });
}

/**
 * 取最近一条记录：走公开的 `read()`，而不是 `board.entries`（private，tsc 报 TS2341）。
 * Host 侧的落盘事实只能这样断言，才知道锁没留在 worker 内存里。
 */
function lastLease(board: CollabBoard) {
  return board.read({ since: 0, limit: 50 }).entries.at(-1)?.lease;
}

function boardTool(): ToolLike {
  const tools: ToolLike[] = [];
  const pi = { registerTool: (definition: never) => tools.push(definition) } as unknown as ExtensionAPI;
  createDesktopBoardFactory()(pi);
  const tool = tools.find((candidate) => candidate.name === BOARD_TOOL_NAME);
  assert.ok(tool);
  return tool;
}

test("worker 的 claim 带租约到达 Host：同侪被挡、负号释放、抢锁字段都在", async () => {
  const env = setup();
  try {
    const seen: Array<Record<string, unknown>> = [];
    const tool = boardTool();
    const ctx = (sessionId: string) => ({ cwd: env.root, sessionManager: { getSessionId: () => sessionId } });
    const asA = () => wireHost(env.root, "main-t", { id: "author-a", name: "worker-a" }, seen);
    const asB = () => wireHost(env.root, "main-t", { id: "author-b", name: "worker-b" }, seen);
    const host = getCollabBoard(env.root, "main-t");

    asA();
    const held = await tool.execute(
      "t1",
      { action: "post", kind: "claim", text: "改 ansi", lease: ["lib/ansi.ts"] },
      undefined,
      undefined,
      ctx("worker-a"),
    );
    // 锁落在 Host 的 JSONL 上，而不是 worker 内存里
    assert.equal(lastLease(host)?.state, "held");
    assert.deepEqual(lastLease(host)?.files, ["lib/ansi.ts"]);
    assert.equal(lastLease(host)?.holderId, "author-a");
    assert.match(held.content[0]?.text ?? "", /lease: lib\/ansi\.ts/);
    // 转发层不许裁剪字段
    assert.deepEqual(seen.at(-1)?.lease, ["lib/ansi.ts"]);

    // 同侪撞锁：报错回到模型侧，且**不烧 seq**（失败不留半条记录）
    asB();
    const blocked = await tool.execute(
      "t2",
      { action: "post", kind: "claim", text: "抢", lease: ["lib/ansi.ts"] },
      undefined,
      undefined,
      ctx("worker-b"),
    );
    assert.match(blocked.content[0]?.text ?? "", /board error: lease conflict: lib\/ansi\.ts/);
    assert.equal(host.head, 1);

    // 负号前缀：worker 侧不解释，交给 Host 的 normalizeLeaseInput（唯一解释点）
    asA();
    const released = await tool.execute(
      "t3",
      { action: "post", kind: "claim", text: "交回", lease: ["-lib/ansi.ts"] },
      undefined,
      undefined,
      ctx("worker-a"),
    );
    assert.equal(lastLease(host)?.state, "released");
    assert.deepEqual(seen.at(-1)?.lease, ["-lib/ansi.ts"]);
    assert.match(released.content[0]?.text ?? "", /released/);

    // 释放之后同侪接得住
    asB();
    const taken = await tool.execute(
      "t4",
      { action: "post", kind: "claim", text: "我改", lease: ["lib/ansi.ts"] },
      undefined,
      undefined,
      ctx("worker-b"),
    );
    assert.equal(lastLease(host)?.state, "held");
    assert.equal(lastLease(host)?.holderId, "author-b");
    assert.match(taken.content[0]?.text ?? "", /held/);
  } finally {
    env.cleanup();
  }
});

test("steal 也一样穿过转发层：只有过期占位能被抢", async () => {
  const env = setup();
  try {
    const seen: Array<Record<string, unknown>> = [];
    const tool = boardTool();
    const ctx = (sessionId: string) => ({ cwd: env.root, sessionManager: { getSessionId: () => sessionId } });
    const asA = () => wireHost(env.root, "main-s", { id: "author-a", name: "worker-a" }, seen);
    const asB = () => wireHost(env.root, "main-s", { id: "author-b", name: "worker-b" }, seen);
    const host = getCollabBoard(env.root, "main-s");

    asA();
    await tool.execute(
      "s1",
      { action: "post", kind: "claim", text: "改 a", lease: ["lib/a.ts"] },
      undefined,
      undefined,
      ctx("worker-a"),
    );

    // 没过期就抢：拒绝，且 steal 确实到达了 Host（否则报错文案不会是 steal rejected）
    asB();
    const refused = await tool.execute(
      "s2",
      { action: "post", kind: "claim", text: "抢", lease: ["lib/a.ts"], steal: true },
      undefined,
      undefined,
      ctx("worker-b"),
    );
    assert.match(refused.content[0]?.text ?? "", /board error: steal rejected/);
    assert.equal(seen.at(-1)?.steal, true);
    assert.equal(host.head, 1);
  } finally {
    env.cleanup();
  }
});
