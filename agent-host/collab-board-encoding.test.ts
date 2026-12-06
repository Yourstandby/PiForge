import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  BoardError,
  collabBoardPath,
  getCollabBoard,
  resetCollabBoardsForTest,
  setCollabBoardRootForTest,
} from "./collab-board.ts";

/**
 * 黑板里的乱码是一条单向路：U+FFFD 一旦写进去，正文就再也回不来了
 * （GBK 字节被当 UTF-8 解码时，每个汉字塌成两个 U+FFFD）。
 * 所以闸门必须在写入侧，这里锁住它。
 */
const root = mkdtempSync(join(tmpdir(), "pf-board-encoding-"));
setCollabBoardRootForTest(root);
after(() => {
  resetCollabBoardsForTest();
  setCollabBoardRootForTest(null);
  rmSync(root, { recursive: true, force: true });
});

const parent = { id: "user:local", name: "You", role: "user" as const };

test("正常中文原样落盘，往返一圈一个字都不变", () => {
  const board = getCollabBoard(root, "collab");
  const text = "交付：左栏换成工作日志（时间轴分组、refs 改 chip）——完成";
  const entry = board.post({ author: parent, kind: "artifact", text });
  assert.equal(entry.text, text);
  const page = board.read({});
  assert.equal(page.entries.at(-1)?.text, text);
  // 落盘那一行也必须是可读中文，而不是被谁按单字节编码写坏。
  const raw = readFileSync(collabBoardPath(root, "collab"), "utf8");
  assert.ok(raw.includes(text), "磁盘上的行应包含原文");
  assert.ok(!raw.includes("\uFFFD"), "磁盘上不该出现 U+FFFD");
});

test("文本里带 U+FFFD 直接拒收，不烧 seq、不落脏行", () => {
  const board = getCollabBoard(root, "collab");
  const before = board.head;
  assert.throws(
    () => board.post({ author: parent, kind: "note", text: "\uFFFD\uFFFD\uFFFD 乱码" }),
    (error: unknown) => {
      assert.ok(error instanceof BoardError);
      assert.match(error.message, /U\+FFFD/);
      assert.match(error.message, /UTF-8/);
      return true;
    },
  );
  assert.equal(board.head, before, "非法写入不能推进游标");
  assert.ok(
    board.read({}).entries.every((entry) => !entry.text.includes("\uFFFD")),
    "黑板里不该有 U+FFFD",
  );
});

test("合法文本但混了单个替换字符也一样拒收", () => {
  const board = getCollabBoard(root, "collab");
  assert.throws(
    () => board.post({ author: parent, kind: "artifact", text: "ok\uFFFD" }),
    BoardError,
  );
});
