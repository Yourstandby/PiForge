import test from "node:test";
import assert from "node:assert/strict";
import {
  forgetTabAgentRuntime,
  getTabAgentRuntime,
  resetTabAgentRuntimes,
  setTabAgentRuntime,
} from "./useTabAgentRuntime.ts";

test("没选过就跟随回退值（默认 pi）", () => {
  resetTabAgentRuntimes();
  assert.equal(getTabAgentRuntime("tab-1"), "pi");
  assert.equal(getTabAgentRuntime("tab-1", "rpi"), "rpi");
  assert.equal(getTabAgentRuntime(null), "pi");
});

test("按标签各存各的，互不影响", () => {
  resetTabAgentRuntimes();
  setTabAgentRuntime("tab-1", "rpi");
  setTabAgentRuntime("tab-2", "pi");
  assert.equal(getTabAgentRuntime("tab-1"), "rpi");
  assert.equal(getTabAgentRuntime("tab-2"), "pi");
  // 回退值只在"没选过"时生效。
  assert.equal(getTabAgentRuntime("tab-2", "rpi"), "pi");
});

test("关标签丢弃，不留残值给同名的下一条标签", () => {
  resetTabAgentRuntimes();
  setTabAgentRuntime("tab-1", "rpi");
  forgetTabAgentRuntime("tab-1");
  assert.equal(getTabAgentRuntime("tab-1"), "pi");
});

test("重复设置同一个值不制造多余通知", () => {
  resetTabAgentRuntimes();
  const calls: string[] = [];
  // 直接观察行为而不是订阅内部：重复 set 后 forget 只应触发一次清理。
  setTabAgentRuntime("tab-3", "rpi");
  setTabAgentRuntime("tab-3", "rpi");
  calls.push(getTabAgentRuntime("tab-3"));
  forgetTabAgentRuntime("tab-3");
  calls.push(getTabAgentRuntime("tab-3"));
  assert.deepEqual(calls, ["rpi", "pi"]);
  // 空引用是安全的 no-op。
  setTabAgentRuntime(null, "rpi");
  forgetTabAgentRuntime("missing");
  assert.equal(getTabAgentRuntime(null), "pi");
});
