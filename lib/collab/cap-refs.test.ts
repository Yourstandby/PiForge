/**
 * 授权 ref 的解析测试（UI 侧）。
 *
 * 钉住的是一条很隐蔽的边界：`cap:seat:coder:mcp:github` 里的 agentId 自己带冒号，
 * 老写法 split(":")[1] 会切出 "seat"，于是 UI 上"Coder 已授予"和宿主实际给出的
 * 授权对不上 —— 界面上完全看不出来，只有子 Agent 缺权限时才发现。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "@contract/domains/board";
import { buildView } from "./model.ts";

function grantEntry(seq: number, refs: string[], text = "授权"): BoardEntry {
  return {
    seq,
    at: seq,
    kind: "grant",
    text,
    author: { id: "parent", name: "Director", role: "parent" },
    refs,
  };
}

const view = (board: BoardEntry[]) =>
  buildView({ now: 1_000_000, sessionId: "s1", subagents: [], fleet: [], board });

test("带冒号的 agentId 能正确解析出来（seat:coder 不是 seat）", () => {
  const caps = view([grantEntry(1, ["cap:seat:coder:mcp:github"])]).caps;
  assert.deepEqual(Object.keys(caps), ["seat:coder"]);
  assert.equal(caps["seat:coder"]?.[0]?.id, "github");
  assert.equal(caps["seat:coder"]?.[0]?.kind, "mcp");
});

test("subagent:xxx 这种带冒号的 id 同样正确", () => {
  const caps = view([grantEntry(1, ["cap:subagent:abc123:skill:playwright"])]).caps;
  assert.deepEqual(Object.keys(caps), ["subagent:abc123"]);
});

test("同 key 后写覆盖前写：撤销是最后一条就生效", () => {
  const caps = view([
    grantEntry(1, ["cap:seat:coder:mcp:github"]),
    grantEntry(2, ["cap:seat:coder:mcp:github", "revoke"]),
  ]).caps;
  assert.equal(caps["seat:coder"]?.[0]?.granted, false);
});

test("坏 ref 与其它 kind 一律忽略", () => {
  const caps = view([
    grantEntry(1, ["cap:bad"]),
    { ...grantEntry(2, ["cap:x:tool:bash"]), kind: "note" },
  ]).caps;
  assert.deepEqual(Object.keys(caps), []);
});
