import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  BoardError,
  getCollabBoard,
  resetCollabBoardsForTest,
  setCollabBoardRootForTest,
} from "./collab-board.ts";

/**
 * 契约（1）：黑板记录分两层 —— text/summary 是"这一轮做了什么"的一句话，
 * detail 是全文。流里只渲染 summary，抽屉里看 detail。
 */
const root = mkdtempSync(join(tmpdir(), "pf-board-report-"));
setCollabBoardRootForTest(root);
after(() => {
  resetCollabBoardsForTest();
  setCollabBoardRootForTest(null);
  rmSync(root, { recursive: true, force: true });
});

const parent = { id: "agent:test", name: "主 Agent", role: "parent" as const };

test("summary / detail 原样落盘，往返不变", () => {
  const board = getCollabBoard(root, "report");
  const entry = board.post({
    author: parent,
    kind: "answer",
    text: "改完了灰度脚本",
    summary: "灰度过闸，待你确认范围",
    detail: "## 结论\n\n改完了灰度脚本，跑了两轮 dry-run。\n\n- 第一步\n- 第二步",
  });
  assert.equal(entry.summary, "灰度过闸，待你确认范围");
  assert.ok(entry.detail?.includes("dry-run"));
  const last = board.read({}).entries.at(-1);
  assert.equal(last?.summary, "灰度过闸，待你确认范围");
});

test("summary 超 40 字直接拒收：截出来的半句话比没有更糟", () => {
  const board = getCollabBoard(root, "report");
  assert.throws(
    () => board.post({ author: parent, kind: "note", text: "x", summary: "字".repeat(41) }),
    (error: unknown) => {
      assert.ok(error instanceof BoardError);
      assert.match(error.message, /summary must be at most 40/);
      return true;
    },
  );
});

test("不带 summary/detail 的老写法仍然可用（向后兼容）", () => {
  const board = getCollabBoard(root, "report");
  const entry = board.post({ author: parent, kind: "note", text: "只有正文" });
  assert.equal(entry.summary, undefined);
  assert.equal(entry.detail, undefined);
});

test("summary 里的 U+FFFD 一样被拦（编码闸门覆盖新字段）", () => {
  const board = getCollabBoard(root, "report");
  assert.throws(
    () => board.post({ author: parent, kind: "note", text: "ok", summary: "坏\uFFFD" }),
    BoardError,
  );
});
