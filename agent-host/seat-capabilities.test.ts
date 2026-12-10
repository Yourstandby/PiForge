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

/**
 * 席位不再自带预设能力：
 *
 * 原来 TeamSeat 上写着 Coder = ts-refactor/git-flow + filesystem，派出去的子 Agent
 * 就带着这三样开工 —— 但机器上装没装没人知道（见 lib/collab/installed-caps.ts）。
 * 现在默认一律为空，能力只由人从真清单里授予（board 来源）。
 */
test("席位不再自带预设能力：默认空表", () => {
  const resolved = resolveCapabilities({ name: "Coder" });
  assert.deepEqual(resolved.skills, []);
  assert.deepEqual(resolved.mcp, []);
  assert.deepEqual(resolved.grants, []);
});

test("席位招募的子 Agent 继承父级能力", () => {
  const parent: CapabilityGrant[] = [{ kind: "skill", id: "playwright", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "UI", parent });
  assert.ok(resolved.skills.includes("playwright"), "父级真的接了的能力要传下去");
  assert.equal(resolved.skills.includes("ts-refactor"), false, "不再有写在代码里的预设能力");
});

test("非席位的一次性调研 agent 不继承席位本事", () => {
  const parent: CapabilityGrant[] = [{ kind: "mcp", id: "postgres", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "researcher-1", parent });
  assert.deepEqual(resolved.skills, []);
  assert.deepEqual(resolved.mcp, []);
});

test("运行期授予是唯一来源：板上给了才有", () => {
  const granted: CapabilityGrant[] = [{ kind: "mcp", id: "github", source: "board", active: true }];
  const resolved = resolveCapabilities({ name: "Coder", granted });
  assert.deepEqual(resolved.mcp, ["github"]);
});

test("撤销压过继承：同一 id 以来源更近的为准", () => {
  const granted: CapabilityGrant[] = [{ kind: "mcp", id: "filesystem", source: "board", active: false }];
  const parent: CapabilityGrant[] = [{ kind: "mcp", id: "filesystem", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "Coder", granted, parent });
  assert.deepEqual(resolved.mcp, [], "撤销后不该还带着");
});

test("未知名字返回空表而不是抛错", () => {
  assert.deepEqual(resolveCapabilities({ name: "" }), { skills: [], mcp: [], grants: [] });
  assert.deepEqual(resolveCapabilities({ name: "查无此人" }).mcp, []);
});

test("合并进能力契约时去重，不覆盖已有 tools", () => {
  const resolved = resolveCapabilities({
    name: "Coder",
    granted: [
      { kind: "mcp", id: "filesystem", source: "board", active: true },
      { kind: "skill", id: "ts-refactor", source: "board", active: true },
    ],
  });
  const merged = capabilitiesToContract(resolved, {
    ...EMPTY_CAPABILITIES,
    tools: ["read", "bash"],
    mcp: ["filesystem"],
  });
  assert.deepEqual(merged.tools, ["read", "bash"]);
  assert.deepEqual(merged.mcp, ["filesystem"]);
  assert.equal(new Set(merged.skills).size, merged.skills.length);
});
