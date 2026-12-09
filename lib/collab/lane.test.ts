import test from "node:test";
import assert from "node:assert/strict";
import { laneModeOf } from "./lane.ts";

test("没有模式记录按单 Agent 处理：普通会话不该被当成 Director", () => {
  assert.equal(laneModeOf([]), "solo");
  assert.equal(laneModeOf([{ refs: ["task:t1"] }]), "solo");
});

test("以最后一条 mode ref 为准（黑板 append-only）", () => {
  const entries = [
    { refs: ["mode:collab"] },
    { refs: ["task:t1"] },
    { refs: ["mode:solo"] },
    { refs: ["mode:collab"] },
  ];
  assert.equal(laneModeOf(entries), "collab");
  assert.equal(laneModeOf(entries.slice(0, 3)), "solo");
});

test("不认散文：只有 refs 里的 mode: 才算", () => {
  assert.equal(laneModeOf([{ refs: [] }, {}]), "solo");
});
