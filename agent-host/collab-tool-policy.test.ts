import test from "node:test";
import assert from "node:assert/strict";
import {
  DELEGATE_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  directorTools,
  policyEvidence,
  seatTools,
  toolsForRole,
} from "./collab-tool-policy.ts";

const ALL = ["read", "grep", "find", "ls", "bash", "edit", "write", "spawn_agent", "fleet", "board"];

test("Director 拿不到写文件的能力：bash 也算写", () => {
  const tools = directorTools(ALL);
  for (const name of WRITE_TOOL_NAMES) assert.equal(tools.includes(name), false, name + " 不该留");
  for (const name of ["read", "grep", "find", "ls", "fleet", "board"]) assert.equal(tools.includes(name), true, name + " 该留");
});

test("席位拿不到派活能力：套娃是真实事故", () => {
  const tools = seatTools(ALL);
  for (const name of DELEGATE_TOOL_NAMES) assert.equal(tools.includes(name), false, name + " 不该留");
  assert.equal(tools.includes("edit"), true, "席位要能干活");
});

test("裁剪只减不增，且保持原顺序", () => {
  const tools = toolsForRole("director", ALL);
  assert.deepEqual(tools, ALL.filter((name) => !WRITE_TOOL_NAMES.includes(name)));
});

test("证据可读：接线后能断言到底删了什么", () => {
  const evidence = policyEvidence("director", ALL);
  assert.equal(evidence.before, ALL.length);
  assert.equal(evidence.after, ALL.length - WRITE_TOOL_NAMES.filter((name) => ALL.includes(name)).length);
  assert.ok(evidence.removed.includes("bash"));
});

test("不认识的名字原样保留（别把 MCP 工具误伤掉）", () => {
  const tools = toolsForRole("seat", ["mcp__github__create_issue", "read"]);
  assert.deepEqual(tools, ["mcp__github__create_issue", "read"]);
});

test("泳道选择：协作裁写工具，solo 原样返回", async () => {
  const { selectLaneTools } = await import("./collab-tool-policy.ts");
  const all = ["read", "bash", "edit", "write", "fleet"];
  assert.deepEqual(selectLaneTools("solo", all), all);
  assert.deepEqual(selectLaneTools("collab", all), ["read", "fleet"]);
});
