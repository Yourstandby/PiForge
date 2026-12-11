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
import { TEAM_SEATS } from "../lib/collab/team.ts";

/**
 * 席位自带预设能力（工卡口径）：
 *
 * 中途有一版把默认清空，理由是"机器上装没装没人知道"。但空数组同样骗人：面板印着
 * "可以接入"，派出去的席位却只会回一句没有那个工具。装没装由 installed-caps 单独报，
 * 配置归配置（见 lib/collab/team.ts 的 TEAM_SEATS）。
 */
test("席位自带预设能力：默认按工卡给", () => {
  const resolved = resolveCapabilities({ name: "Coder" });
  assert.deepEqual(resolved.skills, ["ts-refactor", "git-flow"]);
  assert.deepEqual(resolved.mcp, ["filesystem"]);
  assert.ok(resolved.grants.every((row) => row.source === "seat" && row.active));
});

/**
 * 项目级工卡覆盖（seat-config）由调用方解析好传进来：这一层不再查常量表。
 * 少了这条通道，人改过工卡之后面板是新的、授权还是旧的。
 */
test("传入已解析的席位时以它为准", () => {
  const resolved = resolveCapabilities({
    name: "Coder",
    seat: { ...TEAM_SEATS[0]!, skills: ["ui-ux-pro-max"], mcp: ["github"] },
  });
  assert.deepEqual(resolved.skills, ["ui-ux-pro-max"]);
  assert.deepEqual(resolved.mcp, ["github"]);
});

test("席位招募的子 Agent 继承父级能力", () => {
  const parent: CapabilityGrant[] = [{ kind: "skill", id: "playwright", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "UI", parent });
  assert.ok(resolved.skills.includes("playwright"), "父级真的接了的能力要传下去");
  assert.ok(resolved.skills.includes("ts-refactor"), "席位自己的预设不能被继承逻辑吃掉");
});

test("非席位的一次性调研 agent 不继承席位本事", () => {
  const parent: CapabilityGrant[] = [{ kind: "mcp", id: "postgres", source: "seat", active: true }];
  const resolved = resolveCapabilities({ name: "researcher-1", parent });
  assert.deepEqual(resolved.skills, []);
  assert.deepEqual(resolved.mcp, []);
});

test("运行期授予追加在席位预设之上", () => {
  const granted: CapabilityGrant[] = [{ kind: "mcp", id: "github", source: "board", active: true }];
  const resolved = resolveCapabilities({ name: "Coder", granted });
  assert.deepEqual(resolved.mcp, ["filesystem", "github"]);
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
