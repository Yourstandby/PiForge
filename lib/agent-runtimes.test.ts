import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AGENT_RUNTIME,
  isAgentRuntimeId,
  requiresHostRestart,
  type AgentRuntimeId,
} from "./agent-runtimes.ts";
import { mergeDesktopSettings, validateDesktopSettingsBody } from "./desktop-settings.ts";

test("默认底座是 pi：不写字段就是引入开关之前的行为", () => {
  assert.equal(DEFAULT_AGENT_RUNTIME, "pi");
  assert.equal(mergeDesktopSettings({}).agentRuntime, undefined);
});

test("isAgentRuntimeId 只认这两个值", () => {
  assert.equal(isAgentRuntimeId("pi"), true);
  assert.equal(isAgentRuntimeId("rpi"), true);
  for (const value of ["", "RPI", "claude", null, 1, {}]) {
    assert.equal(isAgentRuntimeId(value), false, String(value));
  }
});

test("mergeDesktopSettings 只落合法值，脏值当作没写", () => {
  assert.equal(mergeDesktopSettings({ agentRuntime: "rpi" }).agentRuntime, "rpi");
  assert.equal(mergeDesktopSettings({ agentRuntime: "nope" }).agentRuntime, undefined);
  assert.equal(mergeDesktopSettings({ agentRuntime: 5 }).agentRuntime, undefined);
});

test("validateDesktopSettingsBody 拦住非法底座", () => {
  assert.equal(validateDesktopSettingsBody({ agentRuntime: "rpi" }), null);
  assert.equal(validateDesktopSettingsBody({ agentRuntime: "pi" }), null);
  assert.match(String(validateDesktopSettingsBody({ agentRuntime: "rust" })), /agentRuntime/);
});

test("requiresHostRestart 只在真的换了才要求重启", () => {
  const ids: AgentRuntimeId[] = ["pi", "rpi"];
  assert.equal(requiresHostRestart(ids[0], ids[0]), false);
  assert.equal(requiresHostRestart(ids[0], ids[1]), true);
});
