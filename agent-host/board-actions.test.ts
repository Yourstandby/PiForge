import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCollabBoard, resetCollabBoardsForTest, setCollabBoardRootForTest } from "./collab-board.ts";
import {
  bindBoardScope,
  boardScopeSizeForTest,
  resetBoardScopesForTest,
  resolveBoardScope,
} from "./board-scope.ts";
import { runBoardAction } from "./board-actions.ts";
import { createDesktopBoardFactory, BOARD_TOOL_NAME } from "./desktop-board-extension.ts";
import type { ExtensionAPI } from "./sdk-adapter.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-board-actions-"));
  setCollabBoardRootForTest(root);
  resetCollabBoardsForTest();
  resetBoardScopesForTest();
  return {
    root,
    cleanup: () => {
      setCollabBoardRootForTest(null);
      resetCollabBoardsForTest();
      resetBoardScopesForTest();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("没有登记映射的会话用自己那块黑板，行为与旧路径一致", () => {
  const env = setup();
  try {
    assert.deepEqual(resolveBoardScope("solo"), { board: "solo", role: "parent", name: "solo" });
  } finally {
    env.cleanup();
  }
});

test("子会话折到父会话的黑板，并保留自己的作者角色与名字", () => {
  const env = setup();
  try {
    bindBoardScope("child-1", { root: "main", role: "subagent", name: "auth-reviewer" });
    bindBoardScope("fleet-1", { root: "main", role: "fleet", name: "auditor" });
    assert.deepEqual(resolveBoardScope("child-1"), {
      board: "main",
      role: "subagent",
      name: "auth-reviewer",
    });
    assert.equal(resolveBoardScope("fleet-1").role, "fleet");
    // 再派生一层（当前不允许，但映射不能把进程转死）
    bindBoardScope("grand", { root: "child-1", role: "subagent", name: "g" });
    assert.equal(resolveBoardScope("grand").board, "main");
  } finally {
    env.cleanup();
  }
});

test("映射有上限，淘汰最旧的；空 id 不登记", () => {
  const env = setup();
  try {
    for (let i = 0; i < 600; i++) {
      bindBoardScope(`child-${i}`, { root: "main", role: "subagent", name: `c${i}` });
    }
    assert.ok(boardScopeSizeForTest() <= 512);
    assert.equal(resolveBoardScope("child-599").name, "c599");
    bindBoardScope("", { root: "main", role: "subagent", name: "x" });
    assert.ok(!resolveBoardScope("").board.includes("x"));
  } finally {
    env.cleanup();
  }
});

test("post / read / wait 的返回文案与 details", async () => {
  const env = setup();
  try {
    bindBoardScope("child-1", { root: "main", role: "subagent", name: "auth-reviewer" });
    const board = getCollabBoard(env.root, "main");
    const parentScope = resolveBoardScope("main");

    const posted = await runBoardAction(board, parentScope, "main", {
      action: "post",
      kind: "claim",
      text: "lib/ansi.ts 我改",
      refs: ["lib/ansi.ts"],
    });
    assert.match(posted.text, /^posted #1 parent\/main \[claim\] lib\/ansi\.ts 我改 \(lib\/ansi\.ts\)$/);
    assert.equal(posted.details.head, 1);
    // 写方没给 summary：本地兜底一行，否则左栏会把整段正文铺出来。
    const autoSummary = posted.details.entries[0].summary ?? "";
    assert.ok(autoSummary.length > 0 && autoSummary.length <= 40);

    const childScope = resolveBoardScope("child-1");
    const read = await runBoardAction(board, childScope, "child-1", { action: "read", since: 0 });
    assert.match(read.text, /^board head=1 — 1 条\n#1 parent\/main \[claim\]/);
    assert.equal(read.details.role, "subagent");
    assert.equal(read.details.entries[0].seq, 1);

    const childPost = await runBoardAction(board, childScope, "child-1", {
      action: "post",
      kind: "answer",
      text: "明白，我只读",
    });
    assert.match(childPost.text, /subagent\/auth-reviewer \[answer\]/);

    const empty = await runBoardAction(board, parentScope, "main", {
      action: "wait",
      since: 2,
      timeoutMs: 5,
    });
    assert.match(empty.text, /超时，没有新记录/);
    assert.equal(empty.details.entries.length, 0);
  } finally {
    env.cleanup();
  }
});

test("post 带上附件：路径进记录、也进读板回显（否则派发时模型只剩纯文本）", async () => {
  const env = setup();
  try {
    const board = getCollabBoard(env.root, "main");
    const scope = resolveBoardScope("main");
    const attachments = [
      { kind: "image", path: ".pi/attachments/x-image.jpg", name: "x.jpg", size: 2048 },
    ];
    const posted = await runBoardAction(board, scope, "main", {
      action: "post",
      kind: "note",
      text: "看这张图",
      attachments,
    });
    assert.deepEqual(posted.details.entries[0]?.attachments, attachments);
    assert.match(posted.text, /\[附件 \.pi\/attachments\/x-image\.jpg\]/);
    const read = await runBoardAction(board, scope, "main", { action: "read", since: 0 });
    assert.deepEqual(read.details.entries[0]?.attachments, attachments);
  } finally {
    env.cleanup();
  }
});

test("lease：claim 占位挡同侪；-前缀=释放，无需独立 release 字段（省声明预算）", async () => {
  const env = setup();
  try {
    bindBoardScope("child-lease", { root: "main", role: "subagent", name: "worker" });
    const board = getCollabBoard(env.root, "main");
    const parentScope = resolveBoardScope("main");
    const childScope = resolveBoardScope("child-lease");

    const held = await runBoardAction(board, parentScope, "main", {
      action: "post",
      kind: "claim",
      text: "改 ansi",
      lease: ["lib/ansi.ts"],
    });
    assert.equal(held.details.entries[0]?.lease?.state, "held");
    // 回显：下一条读板的 agent 必须直接看到谁占着哪几个文件，否则只会撞一次拒绝再重试。
    assert.match(held.text, /\{lease: lib\/ansi\.ts @main held\}/);

    await assert.rejects(
      () =>
        runBoardAction(board, childScope, "child-lease", {
          action: "post",
          kind: "claim",
          text: "抢",
          lease: ["lib/ansi.ts"],
        }),
      /lease conflict: lib\/ansi\.ts ← main/,
    );

    // 负号前缀是工具声明里释放的唯一写法：省掉一个独立布尔字段的每轮成本。
    const released = await runBoardAction(board, parentScope, "main", {
      action: "post",
      kind: "claim",
      text: "交回",
      lease: ["-lib/ansi.ts"],
    });
    assert.equal(released.details.entries[0]?.lease?.state, "released");
    assert.deepEqual(released.details.entries[0]?.lease?.files, ["lib/ansi.ts"]);

    const taken = await runBoardAction(board, childScope, "child-lease", {
      action: "post",
      kind: "claim",
      text: "我改",
      lease: ["lib/ansi.ts"],
    });
    assert.equal(taken.details.entries[0]?.lease?.state, "held");
  } finally {
    env.cleanup();
  }
});

test("board 的声明足够小：常驻工具每轮都要重发，膨胀就是每轮多付一次", () => {
  const tools: Array<Record<string, unknown>> = [];
  const pi = { registerTool: (definition: never) => tools.push(definition) } as unknown as ExtensionAPI;
  createDesktopBoardFactory()(pi);
  const definition = tools.find((candidate) => candidate.name === BOARD_TOOL_NAME);
  assert.ok(definition);
  const declaration = JSON.stringify({
    name: definition.name,
    description: definition.description,
    promptSnippet: definition.promptSnippet,
    promptGuidelines: definition.promptGuidelines,
    parameters: definition.parameters,
  });
  const budget = 1_800;
  assert.ok(
    declaration.length <= budget,
    `board 声明 ${declaration.length} 字符，超出预算 ${budget}（每轮都进前缀，改小不要改大）`,
  );
  const guidelines = definition.promptGuidelines as unknown[] | undefined;
  assert.ok((guidelines?.length ?? 0) <= 1, "指导语最多一句：多一句就多一份每轮成本");
});

test("board 工具执行时按 ctx 的会话 id 定位黑板（父子共享同一块）", async () => {
  const env = setup();
  try {
    bindBoardScope("child-9", { root: "main-9", role: "subagent", name: "worker-9" });
    const tools: Array<{
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: unknown,
        onUpdate?: unknown,
        ctx?: unknown,
      ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }>;
    }> = [];
    const pi = { registerTool: (definition: never) => tools.push(definition) } as unknown as ExtensionAPI;
    createDesktopBoardFactory()(pi);
    const tool = tools.find((candidate) => candidate.name === BOARD_TOOL_NAME);
    assert.ok(tool);
    const ctx = { cwd: env.root, sessionManager: { getSessionId: () => "child-9" } };

    await tool.execute("call-1", { action: "post", kind: "note", text: "我开始看 diff 了" }, undefined, undefined, ctx);
    const result = await tool.execute("call-2", { action: "read", since: 0 }, undefined, undefined, ctx);
    assert.match(result.content[0].text ?? "", /#1 subagent\/worker-9 \[note\] 我开始看 diff 了/);
    // 父会话看到的是同一块黑板
    const parentBoard = getCollabBoard(process.env.PI_CODING_AGENT_DIR ?? env.root, "main-9");
    assert.equal(parentBoard.head, 1);
  } finally {
    env.cleanup();
  }
});
