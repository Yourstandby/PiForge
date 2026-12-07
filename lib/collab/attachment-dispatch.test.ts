import assert from "node:assert/strict";
import test from "node:test";
import { buildDispatchMessage } from "./dispatch.ts";
import type { BoardEntry } from "@contract/domains/board";

const base: BoardEntry = {
  seq: 3,
  at: 1,
  author: { id: "you", name: "You", role: "user" },
  kind: "note",
  text: "看这张图",
};

test("附件路径随派发消息带给 Agent（不内联内容）", () => {
  const message = buildDispatchMessage({
    ...base,
    attachments: [{ kind: "image", path: ".pi/collab-attachments/a.png", name: "a.png", size: 10 }],
  });
  assert.match(message, /附件 1 个/);
  assert.match(message, /必须先 read/);
  assert.match(message, /\.pi\/collab-attachments\/a\.png/);
});

test("没有附件时不写空的附件段", () => {
  assert.ok(!buildDispatchMessage(base).includes("必须先 read"));
});
