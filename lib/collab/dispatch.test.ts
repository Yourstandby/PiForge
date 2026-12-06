import assert from "node:assert/strict";
import test from "node:test";
import { buildDispatchMessage } from "./dispatch.ts";
import type { BoardEntry } from "@contract/domains/board";

const entry: BoardEntry = {
  seq: 7,
  at: 1_700_000_000_000,
  author: { id: "you", name: "You", role: "user" },
  kind: "task",
  text: "把同步路径重构成批量写入",
  refs: ["src/sync/a.ts", "src/sync/b.ts"],
};

test("dispatch 指令带黑板定位与下一步动作", () => {
  const message = buildDispatchMessage(entry);
  assert.match(message, /#7 \[task\] 把同步路径重构成批量写入/);
  assert.match(message, /refs=src\/sync\/a\.ts,src\/sync\/b\.ts/);
  assert.match(message, /board 工具/);
  assert.match(message, /spawn_agent/);
});

test("没有 refs 时不写空 refs 段", () => {
  const message = buildDispatchMessage({ ...entry, refs: undefined });
  assert.ok(!message.includes("refs="));
});
