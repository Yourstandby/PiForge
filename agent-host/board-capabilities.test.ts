/**
 * 黑板 grant → 能力授权的解析测试。
 *
 * 这里钉的是两条容易悄悄错掉的规则：同 key 后写覆盖前写（黑板是只追加日志）、
 * 自己身上的撤销优先于全局授权（否则撤销按钮会被全局授权抹平）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "../contract/domains/board.ts";
import { capabilitiesForAgent, parseBoardCapabilities } from "./board-capabilities.ts";

function grant(seq: number, refs: string[]): BoardEntry {
  return {
    seq,
    at: seq,
    kind: "grant",
    text: "授权",
    author: { id: "parent", name: "Director", role: "parent" },
    refs,
  };
}

test("解析 cap:<agent>:<kind>:<id>", () => {
  const parsed = parseBoardCapabilities([grant(1, ["cap:seat:coder:mcp:github"])]);
  assert.deepEqual(parsed.byAgent.get("seat:coder")?.map((row) => row.id), ["github"]);
});

test("同 key 后写覆盖前写：撤销是最后一条就生效", () => {
  const parsed = parseBoardCapabilities([
    grant(1, ["cap:seat:coder:mcp:github"]),
    grant(2, ["cap:seat:coder:mcp:github", "revoke"]),
  ]);
  const rows = parsed.byAgent.get("seat:coder") ?? [];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.active, false);
});

test("agentId 为 * 的算全局授权", () => {
  const parsed = parseBoardCapabilities([grant(1, ["cap:*:skill:playwright"])]);
  assert.deepEqual(parsed.global.map((row) => row.id), ["playwright"]);
});

test("全局授权会补给没有单独声明的 agent", () => {
  const parsed = parseBoardCapabilities([grant(1, ["cap:*:skill:playwright"])]);
  const caps = capabilitiesForAgent(parsed, "subagent-1");
  assert.deepEqual(caps.map((row) => row.id), ["playwright"]);
});

test("自己身上的撤销压过全局授权：否则撤销按钮等于没用", () => {
  const parsed = parseBoardCapabilities([
    grant(1, ["cap:*:mcp:github"]),
    grant(2, ["cap:subagent-1:mcp:github", "revoke"]),
  ]);
  const caps = capabilitiesForAgent(parsed, "subagent-1");
  assert.equal(caps.length, 1);
  assert.equal(caps[0]?.active, false, "自己的撤销必须保留下来");
});

test("非 grant 记录与坏 ref 一律忽略，不抛错", () => {
  const parsed = parseBoardCapabilities([
    { ...grant(1, ["cap:bad"]), kind: "note" },
    grant(2, ["cap:x:tool:bash", "cap"]),
  ]);
  assert.equal(parsed.byAgent.size, 0);
  assert.equal(parsed.global.length, 0);
});
