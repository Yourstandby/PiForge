import test from "node:test";
import assert from "node:assert/strict";
import { pickSessionId } from "./service.ts";

const live = [
  { sessionId: "child", parentSessionId: "root" },
  { sessionId: "root", parentSessionId: null },
  { sessionId: "other", parentSessionId: null },
];

test("RPC 指定的会话还活着 → 用它（不被第一个活会话顶掉）", () => {
  assert.equal(pickSessionId("child", live), "child");
});

test("没指定 → 选根会话，而不是第一个子会话", () => {
  assert.equal(pickSessionId(undefined, live), "root");
});

test("指定的会话已死 → 退回根会话", () => {
  assert.equal(pickSessionId("gone", live), "root");
});

test("全是子会话 → 第一个活会话兜底；没有会话 → undefined", () => {
  assert.equal(pickSessionId(undefined, [{ sessionId: "a", parentSessionId: "x" }]), "a");
  assert.equal(pickSessionId("x", []), undefined);
});
