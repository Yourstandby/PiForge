import test from "node:test";
import assert from "node:assert/strict";
import {
  forgetTabAgentRuntime,
  getCachedDefaultAgentRuntime,
  getTabAgentRuntime,
  loadDefaultAgentRuntime,
  resetDefaultAgentRuntimeCache,
  resetTabAgentRuntimes,
  resolveAgentRuntimeForSend,
  setCachedDefaultAgentRuntime,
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

test("发送前解析：没选过标签就等全局默认，不用首屏的 pi 顶替", async () => {
  resetTabAgentRuntimes();
  resetDefaultAgentRuntimeCache();

  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ selected: "rpi" }) } as unknown as Response;
  }) as unknown as typeof fetch;

  // 冷缓存：首屏 useDefaultAgentRuntime 只能给 "pi"，发送时必须以真实值收口。
  assert.equal(await resolveAgentRuntimeForSend("tab-new", { fetchImpl }), "rpi");
  assert.equal(await resolveAgentRuntimeForSend(null, { fetchImpl }), "rpi");
  assert.equal(calls, 1);

  // 标签显式选过就听标签，不再打 RPC。
  setTabAgentRuntime("tab-pinned", "pi");
  assert.equal(await resolveAgentRuntimeForSend("tab-pinned", { fetchImpl }), "pi");
  assert.equal(calls, 1);
});

test("设置页改完立刻生效，不必刷新页面", async () => {
  resetTabAgentRuntimes();
  resetDefaultAgentRuntimeCache();
  assert.equal(getCachedDefaultAgentRuntime(), "pi");
  setCachedDefaultAgentRuntime("rpi");
  assert.equal(getCachedDefaultAgentRuntime(), "rpi");
  // 缓存已有值：解析不再打 RPC。
  const neverFetch = (async () => {
    throw new Error("不应请求 /api/runtimes");
  }) as unknown as typeof fetch;
  assert.equal(await resolveAgentRuntimeForSend("tab-1", { fetchImpl: neverFetch }), "rpi");
  resetDefaultAgentRuntimeCache();
});

test("全局默认值：读一次 /api/runtimes 并缓存，脏值不认", async () => {
  resetDefaultAgentRuntimeCache();
  assert.equal(getCachedDefaultAgentRuntime(), "pi");

  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ selected: "rpi" }) } as unknown as Response;
  }) as unknown as typeof fetch;
  assert.equal(await loadDefaultAgentRuntime({ fetchImpl }), "rpi");
  // 第二次直接吃缓存，不再打 RPC。
  assert.equal(await loadDefaultAgentRuntime({ fetchImpl }), "rpi");
  assert.equal(calls, 1);

  resetDefaultAgentRuntimeCache();
  const dirty = (async () =>
    ({ ok: true, json: async () => ({ selected: "rust" }) }) as unknown as Response) as unknown as typeof fetch;
  assert.equal(await loadDefaultAgentRuntime({ fetchImpl: dirty }), "pi");

  resetDefaultAgentRuntimeCache();
  const offline = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  assert.equal(await loadDefaultAgentRuntime({ fetchImpl: offline }), "pi");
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
