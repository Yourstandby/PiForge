/**
 * 席位能力继承的规则测试。
 *
 * 之前的实际情况：TeamSeat 上写着每个席位的 skills/mcp，派出去的子 Agent 却
 * 一个都没带 —— 卡片印着 "S2 M1"，实际权限是零。这组测试钉住三条产品决定：
 *   1. 席位预设能力跟着席位走；
 *   2. 席位招募的子 Agent 继承父级能力（非席位的一次性调研不继承）；
 *   3. 运行期授予优先级最高，撤销能压过预设。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { capabilitiesToContract, resolveCapabilities, type CapabilityGrant } from "./seat-capabilities.ts";
import { EMPTY_CAPABILITIES } from "./capability-contract.ts";

test("席位自带预设能力（Coder = ts-refactor/git-flow + filesystem）", () => {
  const resolved = resolveCapabilities({ name: "Coder" });
  assert.deepEqual(resolved.skills.sort(), ["git-flow", "ts-refactor"]);
  assert.deepEqual(resolved.mcp, ["filesystem"]);
  assert.ok(resolved.grants.every((row) => row.source === "seat"));
});

test("席位招募的子 Agent 继承父级能力", () => {
  const parent: CapabilityGrant[] = [{ kind: "skill", id: "playwright", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "UI", parent });
  assert.ok(resolved.skills.includes("playwright"));
  assert.ok(resolved.skills.includes("ts-refactor"), "席位自己的预设不能因继承丢失");
});

test("非席位的一次性调研 agent 不继承席位本事", () => {
  const parent: CapabilityGrant[] = [{ kind: "mcp", id: "postgres", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "researcher-1", parent });
  assert.deepEqual(resolved.skills, []);
  assert.deepEqual(resolved.mcp, []);
});

test("运行期授予能加上预设里没有的能力", () => {
  const granted: CapabilityGrant[] = [{ kind: "mcp", id: "github", source: "board", active: true }];
  const resolved = resolveCapabilities({ name: "Coder", granted });
  assert.ok(resolved.mcp.includes("github"));
  assert.ok(resolved.mcp.includes("filesystem"), "预设仍在");
});

test("撤销压过席位预设：同一 id 以来源更近的为准", () => {
  const granted: CapabilityGrant[] = [{ kind: "mcp", id: "filesystem", source: "board", active: false }];
  const resolved = resolveCapabilities({ name: "Coder", granted });
  assert.ok(!resolved.mcp.includes("filesystem"), "撤销后不该还带着");
  assert.deepEqual(resolved.mcp, []);
});

test("未知名字返回空表而不是抛错", () => {
  assert.deepEqual(resolveCapabilities({ name: "" }), { skills: [], mcp: [], grants: [] });
  assert.deepEqual(resolveCapabilities({ name: "查无此人" }).mcp, []);
});

test("合并进能力契约时去重，不覆盖已有 tools", () => {
  const resolved = resolveCapabilities({ name: "Coder" });
  const merged = capabilitiesToContract(resolved, {
    ...EMPTY_CAPABILITIES,
    tools: ["read", "bash"],
    mcp: ["filesystem"],
  });
  assert.deepEqual(merged.tools, ["read", "bash"]);
  assert.deepEqual(merged.mcp, ["filesystem"]);
  assert.equal(new Set(merged.skills).size, merged.skills.length);
});
