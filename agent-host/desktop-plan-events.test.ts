import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "./sdk-adapter.ts";
import { createDesktopPlanFactory, resetPlanEventsForTest } from "./desktop-plan-extension.ts";
import { getCollabBoard, resetCollabBoardsForTest, setCollabBoardRootForTest } from "./collab-board.ts";
import { readPlanEvents } from "../lib/collab/plan-events.ts";

interface Harness {
  sessionId: string;
  call: (params: unknown) => Promise<unknown>;
  board: () => ReturnType<typeof getCollabBoard>;
  cleanup: () => void;
}

function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "plan-events-"));
  setCollabBoardRootForTest(root);
  const tools: Array<{ execute: (id: string, params: unknown, s?: unknown, u?: unknown, ctx?: unknown) => Promise<unknown> }> = [];
  const pi = {
    on: () => undefined,
    registerTool: (definition: never) => tools.push(definition as never),
  } as unknown as ExtensionAPI;
  createDesktopPlanFactory()(pi);
  const sessionId = "plan-session";
  return {
    sessionId,
    call: (params) => tools[0]!.execute("call", params, undefined, undefined, {
      sessionManager: { getSessionId: () => sessionId },
    }),
    board: () => getCollabBoard(root, sessionId),
    cleanup: () => {
      setCollabBoardRootForTest(null);
      resetCollabBoardsForTest();
      resetPlanEventsForTest();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("列出计划即写一条 plan:open 事件", async () => {
  const h = harness();
  try {
    await h.call({ steps: [{ title: "读代码" }, { title: "改代码", status: "active" }] });
    const events = readPlanEvents(h.board().read({ since: 0 }).entries);
    assert.equal(events.opened, 1);
    assert.equal(events.settled, 0);
    assert.equal(events.lastSteps, 2);
  } finally {
    h.cleanup();
  }
});

test("中间每一步 update 都不写记录（时间线不被刷屏）", async () => {
  const h = harness();
  try {
    await h.call({ steps: [{ title: "a" }, { title: "b" }] });
    await h.call({ update: { index: 0, status: "active" } });
    await h.call({ update: { index: 0, status: "done" } });
    await h.call({ update: { index: 1, status: "active" } });
    assert.equal(h.board().head, 1);
  } finally {
    h.cleanup();
  }
});

test("全部收尾时再写一条 plan:settled", async () => {
  const h = harness();
  try {
    await h.call({ steps: [{ title: "a" }, { title: "b" }] });
    await h.call({ update: { index: 0, status: "done" } });
    await h.call({ update: { index: 1, status: "dropped" } });
    const events = readPlanEvents(h.board().read({ since: 0 }).entries);
    assert.equal(events.opened, 1);
    assert.equal(events.settled, 1);
    assert.equal(h.board().head, 2);
  } finally {
    h.cleanup();
  }
});

test("非法调用（既无 steps 也无 update）不写记录", async () => {
  const h = harness();
  try {
    await h.call({});
    assert.equal(h.board().head, 0);
  } finally {
    h.cleanup();
  }
});
