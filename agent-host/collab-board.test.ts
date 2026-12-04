import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardError,
  collabBoardPath,
  getCollabBoard,
  resetCollabBoardsForTest,
  setCollabBoardRootForTest,
} from "./collab-board.ts";
import { BOARD_MAX_ENTRIES, BOARD_MAX_TEXT_CHARS, BOARD_MAX_PAGE } from "../contract/domains/board.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-board-"));
  setCollabBoardRootForTest(root);
  resetCollabBoardsForTest();
  return {
    root,
    cleanup: () => {
      setCollabBoardRootForTest(null);
      resetCollabBoardsForTest();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const parent = { id: "session-1", name: "main", role: "parent" as const };

test("seq 单调递增，且 write 与 read 的游标语义一致", () => {
  const env = setup();
  try {
    const board = getCollabBoard("/tmp/agent", "session-1");
    assert.equal(board.head, 0);
    const a = board.post({ author: parent, kind: "claim", text: "我占了 lib/ansi.ts" });
    const b = board.post({ author: parent, kind: "note", text: "第二个" });
    assert.deepEqual([a.seq, b.seq], [1, 2]);
    assert.equal(board.head, 2);
    assert.deepEqual(board.read({ since: 1 }).entries.map((e) => e.text), ["第二个"]);
    assert.equal(board.read({ since: 2 }).entries.length, 0);
  } finally {
    env.cleanup();
  }
});

test("落盘为一行一条 JSONL，重启后按文件重放且 seq 继续", () => {
  const env = setup();
  try {
    const first = getCollabBoard("/tmp/agent", "session-1");
    first.post({ author: parent, kind: "note", text: "第一轮", refs: ["src/a.ts"] });
    first.post({ author: parent, kind: "answer", text: "第二轮" });
    const file = collabBoardPath("/tmp/agent", "session-1");
    assert.ok(existsSync(file));
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).seq, 1);

    // 模拟 Host 重启：只清内存，不动文件。
    resetCollabBoardsForTest();
    const again = getCollabBoard("/tmp/agent", "session-1");
    assert.equal(again.head, 2);
    assert.deepEqual(again.read({ since: 0 }).entries.map((e) => e.seq), [1, 2]);
    assert.deepEqual(again.read({ since: 0 }).entries[0].refs, ["src/a.ts"]);
    assert.equal(again.post({ author: parent, kind: "note", text: "重启后" }).seq, 3);
  } finally {
    env.cleanup();
  }
});

test("同一会话共享一个实例（worker 不会各持一份内存副本）", () => {
  const env = setup();
  try {
    const a = getCollabBoard("/tmp/agent", "session-1");
    const b = getCollabBoard("/tmp/agent", "session-1");
    assert.equal(a, b);
    assert.notEqual(a, getCollabBoard("/tmp/agent", "session-2"));
  } finally {
    env.cleanup();
  }
});

test("单行坏数据被跳过，不影响其余记录", () => {
  const env = setup();
  try {
    const file = collabBoardPath("/tmp/agent", "session-1");
    const good = JSON.stringify({ seq: 1, at: 1, author: parent, kind: "note", text: "ok" });
    writeFileSync(
      file,
      [good, "{ 半截写入", JSON.stringify({ seq: 3, at: 3, author: parent, kind: "nope", text: "x" }), ""].join("\n"),
      "utf8",
    );
    const board = getCollabBoard("/tmp/agent", "session-1");
    assert.equal(board.head, 1);
    assert.equal(board.read({ since: 0 }).entries.length, 1);
  } finally {
    env.cleanup();
  }
});

test("内存上限只裁内存，不裁磁盘；head 继续增长", () => {
  const env = setup();
  try {
    const board = getCollabBoard("/tmp/agent", "session-1");
    for (let i = 0; i < BOARD_MAX_ENTRIES + 20; i++) {
      board.post({ author: parent, kind: "note", text: `第 ${i} 条` });
    }
    assert.equal(board.head, BOARD_MAX_ENTRIES + 20);
    // 内存被裁到 500 条，所以 since=0 只能看到剩下的末尾部分，且仍受页上限约束。
    assert.equal(board.read({ since: 0, limit: BOARD_MAX_PAGE }).entries.length, BOARD_MAX_PAGE);
    assert.equal(board.read({ limit: BOARD_MAX_PAGE }).entries.length, BOARD_MAX_PAGE);
    assert.equal(board.read({ since: BOARD_MAX_ENTRIES, limit: BOARD_MAX_PAGE }).entries.length, 20);
    resetCollabBoardsForTest();
    const replayed = getCollabBoard("/tmp/agent", "session-1");
    assert.equal(replayed.head, BOARD_MAX_ENTRIES + 20);
    const all = readFileSync(replayed.path, "utf8").trim().split("\n");
    assert.equal(all.length, BOARD_MAX_ENTRIES + 20);
  } finally {
    env.cleanup();
  }
});

test("kind / authorId / limit 过滤，limit 被钳到页上限", () => {
  const env = setup();
  try {
    const board = getCollabBoard("/tmp/agent", "session-1");
    const worker = { id: "task-9", name: "worker-9", role: "worker" as const };
    board.post({ author: parent, kind: "question", text: "谁在改 lib/ansi.ts？" });
    board.post({ author: worker, kind: "claim", text: "我在改" });
    board.post({ author: worker, kind: "note", text: "还剩两处" });
    assert.deepEqual(board.read({ kind: "claim" }).entries.map((e) => e.author.id), ["task-9"]);
    assert.equal(board.read({ authorId: "task-9" }).entries.length, 2);
    assert.equal(board.read({ limit: 9999 }).entries.length, 3);
  } finally {
    env.cleanup();
  }
});

test("非法输入立刻抛 BoardError，而不是写一条坏记录", () => {
  const env = setup();
  try {
    const board = getCollabBoard("/tmp/agent", "session-1");
    assert.throws(() => board.post({ author: parent, kind: "note", text: "   " }), BoardError);
    assert.throws(
      () => board.post({ author: parent, kind: "note", text: "x".repeat(BOARD_MAX_TEXT_CHARS + 1) }),
      BoardError,
    );
    assert.throws(
      () => board.post({ author: parent, kind: "shout" as never, text: "x" }),
      BoardError,
    );
    assert.throws(
      () => board.post({ author: { id: "", name: "x", role: "parent" }, kind: "note", text: "x" }),
      BoardError,
    );
    assert.equal(board.head, 0);
  } finally {
    env.cleanup();
  }
});

test("subscribe 收到新记录，waitFor 命中即返回，超时返回空数组", async () => {
  const env = setup();
  try {
    const board = getCollabBoard("/tmp/agent", "session-1");
    const seen: number[] = [];
    const off = board.subscribe((entry) => seen.push(entry.seq));
    board.post({ author: parent, kind: "note", text: "一" });
    assert.deepEqual(seen, [1]);

    const waiting = board.waitFor({ since: 1 }, 5_000);
    setTimeout(() => board.post({ author: parent, kind: "answer", text: "二" }), 5);
    const hit = await waiting;
    assert.deepEqual(hit.map((e) => e.seq), [2]);

    const empty = await board.waitFor({ since: 99 }, 10);
    assert.deepEqual(empty, []);

    off();
    board.post({ author: parent, kind: "note", text: "三" });
    assert.deepEqual(seen, [1, 2]);
  } finally {
    env.cleanup();
  }
});

test("sessionId 被清洗成安全文件名，不能穿透目录", () => {
  const env = setup();
  try {
    const path = collabBoardPath("/tmp/agent", "../../etc/passwd");
    assert.ok(!path.includes(".."));
    assert.ok(path.startsWith(env.root));
  } finally {
    env.cleanup();
  }
});
