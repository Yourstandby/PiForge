import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boardPromptPrefix,
  fabricRemoteBoardKey,
  mergeIntoLocalBoard,
  readLocalBoardTail,
  remoteBoardTail,
  toFabricEntry,
} from "./board-bridge.ts";
import { sanitizeBoardHandoff } from "../../contract/domains/fabric.ts";
import { getCollabBoard, resetCollabBoardsForTest, setCollabBoardRootForTest } from "../collab-board.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-board-bridge-"));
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

test("对端传来的脏数据被清掉，不会污染本机黑板", () => {
  const cleaned = sanitizeBoardHandoff([
    { seq: 3, kind: "claim", author: "worker/w1", text: "  我改 lib/ansi.ts  " },
    { seq: "x", kind: "shout", author: "", text: "kind 不认识就降级" },
    { seq: 9, text: "" },
    null,
    42,
    { seq: 10, kind: "note", author: "a".repeat(200), text: "t".repeat(400) },
  ]);
  assert.equal(cleaned.length, 3);
  assert.deepEqual(cleaned[0], { seq: 3, kind: "claim", author: "worker/w1", text: "我改 lib/ansi.ts" });
  assert.equal(cleaned[1].kind, "shout");
  assert.equal(cleaned[1].author, "remote/unknown");
  assert.ok(cleaned[2].author.length <= 60);
  assert.ok(cleaned[2].text.length <= 300);
  assert.deepEqual(sanitizeBoardHandoff("nope"), []);
});

test("派活带走本机黑板尾部，交付时把对端声明并回来（作者标 remote）", () => {
  const env = setup();
  try {
    const board = getCollabBoard(env.root, "main-session");
    board.post({ author: { id: "session", name: "main", role: "parent" }, kind: "claim", text: "lib/ansi.ts 我改" });
    const tail = readLocalBoardTail(env.root, "main-session");
    assert.equal(tail.length, 1);
    assert.equal(tail[0].author, "parent/main");
    assert.match(boardPromptPrefix(tail), /协作黑板[\s\S]*- \[claim\] parent\/main: lib\/ansi\.ts 我改/);
    assert.equal(boardPromptPrefix([]), "");

    const merged = mergeIntoLocalBoard(env.root, "main-session", [
      { seq: 7, kind: "claim", author: "worker/w9", text: "我只读 docs/" },
      { seq: 8, kind: "shout", author: "worker/w9", text: "不认识的 kind 降级成 note" },
    ]);
    assert.equal(merged, 2);
    const page = board.read({ since: 1, limit: 10 });
    assert.equal(page.entries.length, 2);
    assert.equal(page.entries[0].author.role, "remote");
    assert.equal(page.entries[0].author.name, "worker/w9");
    assert.equal(page.entries[1].kind, "note");
    // 跨机 seq 不可比：并入时本机重新发号
    assert.deepEqual(page.entries.map((entry) => entry.seq), [2, 3]);
  } finally {
    env.cleanup();
  }
});

test("远端黑板键与 runner 里的 parentSessionId 同一个公式", () => {
  assert.equal(fabricRemoteBoardKey("0123456789abcdef"), "fabric-01234567");
  const env = setup();
  try {
    const board = getCollabBoard(env.root, fabricRemoteBoardKey("0123456789abcdef"));
    board.post({ author: { id: "child", name: "remote-worker", role: "subagent" }, kind: "note", text: "远端记录" });
    const tail = remoteBoardTail(env.root, "0123456789abcdef");
    assert.equal(tail.length, 1);
    assert.equal(tail[0].author, "subagent/remote-worker");
    assert.equal(toFabricEntry(board.read({ since: 0 }).entries[0]).text, "远端记录");
  } finally {
    env.cleanup();
  }
});

test("没有远端记录时返回空数组（不创建文件、不抛错）", () => {
  const env = setup();
  try {
    assert.deepEqual(remoteBoardTail(env.root, "ffffffffffffffff"), []);
  } finally {
    env.cleanup();
  }
});
