import test from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_CAPABILITIES,
  describeCapabilities,
  detectCapabilityGaps,
  mergeCapabilities,
  parseCapabilityContract,
  planCapabilityRepair,
} from "./capability-contract.ts";

test("needs 缺字段给空集，类型不对直接拒绝", () => {
  const empty = parseCapabilityContract(undefined);
  assert.equal(empty.ok, true);
  if (empty.ok) assert.deepEqual(empty.contract, EMPTY_CAPABILITIES);

  const bad = parseCapabilityContract({ tools: "bash" });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.code, "E_NEEDS_SHAPE");

  const ok = parseCapabilityContract({ tools: ["bash", "bash", " write "], mcp: ["filesystem"] });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.contract, { tools: ["bash", "write"], mcp: ["filesystem"], skills: [] });
});

test("合并是并集且去重，顺序稳定", () => {
  const merged = mergeCapabilities(
    { tools: ["bash"], mcp: [], skills: [] },
    { tools: ["write", "bash"], mcp: ["fs"], skills: [] },
  );
  assert.deepEqual(merged, { tools: ["bash", "write"], mcp: ["fs"], skills: [] });
});

test("工具没授权 → tool 缺口，且从证据里抠出工具名", () => {
  const gaps = detectCapabilityGaps("tool error: PERMISSION_MISSING — tool=bash is not granted");
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0]?.kind, "tool");
  if (gaps[0]?.kind === "tool") assert.equal(gaps[0].name, "bash");
});

test("MCP 没连上 → mcp 缺口", () => {
  const gaps = detectCapabilityGaps("mcp__filesystem not connected: server unavailable");
  assert.ok(gaps.some((gap) => gap.kind === "mcp"));
});

test("缺二进制 / 契约缺判据 → manual，不自动重试", () => {
  const plan = planCapabilityRepair(detectCapabilityGaps("frobnicator: command not found"));
  assert.equal(plan.repairable, false);
  assert.ok(plan.manual.some((gap) => gap.kind === "toolchain"));

  const contractGap = planCapabilityRepair(detectCapabilityGaps("E_CONTRACT_MISSING 没有契约"));
  assert.equal(contractGap.repairable, false);
  assert.ok(contractGap.manual.some((gap) => gap.kind === "contract"));
});

test("没有证据就不猜缺口", () => {
  assert.deepEqual(detectCapabilityGaps("正常输出，没有任何错误"), []);
  assert.deepEqual(detectCapabilityGaps(""), []);
});

test("派活文本里能读出被授权的能力", () => {
  assert.equal(describeCapabilities(EMPTY_CAPABILITIES), "tools=(read-only)");
  assert.equal(
    describeCapabilities({ tools: ["bash"], mcp: ["fs"], skills: [] }),
    "tools=bash mcp=fs",
  );
});
