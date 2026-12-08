/**
 * 能力分级测试：判据是“能不能改变外部世界”，不是“谁申请的”。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { anyGated, capabilityRisk } from "./capability-risk.ts";

test("只读能力直接放行，不需要 Gate", () => {
  assert.equal(capabilityRisk("skill", "ts-refactor").gated, false);
  assert.equal(capabilityRisk("mcp", "filesystem").gated, false);
});

test("有对外副作用的能力要过 Gate，并给出原因", () => {
  const github = capabilityRisk("mcp", "github");
  assert.equal(github.gated, true);
  assert.match(github.reason ?? "", /对外通道/);
  assert.equal(capabilityRisk("mcp", "postgres").gated, true);
});

test("未知名字一律按有风险处理：白名单才安全", () => {
  assert.equal(capabilityRisk("mcp", "某个刚装的服务器").gated, true);
  assert.equal(capabilityRisk("skill", "unknown-skill").gated, true);
});

test("大小写与空格不影响判定", () => {
  assert.equal(capabilityRisk("mcp", "  FileSystem ").gated, false);
});

test("空 id 不该被当成安全项", () => {
  assert.equal(capabilityRisk("mcp", "").gated, true);
});

test("anyGated 只要有一条风险就为真", () => {
  assert.equal(anyGated([{ kind: "skill", id: "git-flow" }]), false);
  assert.equal(anyGated([{ kind: "skill", id: "git-flow" }, { kind: "mcp", id: "github" }]), true);
});
