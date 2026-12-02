import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkTaskContractGate,
  contractPathFor,
  evaluateTaskContract,
  isGateEnabled,
  mentionsId,
  pathsOverlap,
} from "./task-contract-gate.ts";

const contract = (overrides = {}) =>
  JSON.stringify({
    version: 1,
    taskId: "t1",
    slices: [
      { id: "w1", paths: ["lib/a"], verify: ["npm run verify -- --changed"], brief: "改 lib/a" },
      { id: "w2", paths: ["lib/b"], verify: ["npm run verify -- --changed"], brief: "改 lib/b" },
    ],
    assumptions: [],
    ...overrides,
  });

test("pathsOverlap 判相等与上下级", () => {
  assert.equal(pathsOverlap("lib", "lib/a.ts"), true);
  assert.equal(pathsOverlap("lib", "lib2"), false);
  assert.equal(pathsOverlap("lib\\a", "lib/a"), true);
});

test("mentionsId 按词边界匹配", () => {
  assert.equal(mentionsId("参考 w1 的实现", "w1"), true);
  assert.equal(mentionsId("参考 w10 的实现", "w1"), false);
});

test("自洽契约通过", () => {
  const verdict = evaluateTaskContract(contract(), "t1");
  assert.equal(verdict.ok, true, verdict.message);
  assert.equal(verdict.read, true);
});

test("结构性错误逐条判死", () => {
  assert.equal(evaluateTaskContract("{", "t1").code, "E_CONTRACT_JSON");
  assert.equal(evaluateTaskContract(contract({ taskId: "t2" }), "t1").code, "E_CONTRACT_TASK_ID");
  assert.equal(evaluateTaskContract(contract({ slices: [] }), "t1").code, "E_CONTRACT_SLICES");
  assert.equal(
    evaluateTaskContract(contract({ slices: [{ id: "w1", paths: [], verify: ["x"] }] }), "t1").code,
    "E_PATHS_EMPTY",
  );
  assert.equal(
    evaluateTaskContract(contract({ slices: [{ id: "w1", paths: ["lib"], verify: [] }] }), "t1").code,
    "E_VERIFY_EMPTY",
  );
});

test("路径相交与跨片引用判死", () => {
  const overlap = contract({
    slices: [
      { id: "w1", paths: ["lib"], verify: ["x"] },
      { id: "w2", paths: ["lib/b"], verify: ["x"] },
    ],
  });
  assert.equal(evaluateTaskContract(overlap, "t1").code, "E_PATHS_OVERLAP");

  const parsed = JSON.parse(contract());
  parsed.slices[0].brief = "按 w2 的接口写";
  assert.equal(evaluateTaskContract(JSON.stringify(parsed), "t1").code, "E_CROSS_REF");

  parsed.slices[0].dependsOn = ["w2"];
  assert.equal(evaluateTaskContract(JSON.stringify(parsed), "t1").ok, true);
});

test("假设分级判死", () => {
  assert.equal(
    evaluateTaskContract(contract({ assumptions: [{ kind: "fatal", text: "选型未定" }] }), "t1").code,
    "E_ASSUMPTION_FATAL",
  );
  assert.equal(
    evaluateTaskContract(contract({ assumptions: [{ kind: "verifiable", text: "配置已在" }] }), "t1").code,
    "E_ASSUMPTION_UNVERIFIED",
  );
  assert.equal(
    evaluateTaskContract(contract({ assumptions: [{ kind: "verifiable", text: "配置已在", verifiedBy: "grep FOO .env" }] }), "t1").ok,
    true,
  );
});

test("--full 只告警", () => {
  const verdict = evaluateTaskContract(
    contract({ slices: [{ id: "w1", paths: ["lib"], verify: ["npm run verify -- --full"] }] }),
    "t1",
  );
  assert.equal(verdict.ok, true);
  assert.equal(verdict.warnings.length, 1);
});

test("闸门：没传 taskId 跳过，传了但缺文件拒绝", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-"));
  const skipped = checkTaskContractGate({ cwd });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.read, false);

  const missing = checkTaskContractGate({ cwd, taskId: "t1" });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "E_CONTRACT_MISSING");
});

test("闸门：读盘后按契约判定，关闭开关直接放行", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-"));
  const file = contractPathFor(cwd, "t1");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contract(), "utf8");
  assert.equal(checkTaskContractGate({ cwd, taskId: "t1" }).ok, true);

  const disabled = checkTaskContractGate({ cwd, taskId: "t1", gateEnabled: false });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.read, false);
});

test("isGateEnabled 读取环境变量", () => {
  const previous = process.env.PIFORGE_TASK_CONTRACT_GATE;
  process.env.PIFORGE_TASK_CONTRACT_GATE = "off";
  assert.equal(isGateEnabled(), false);
  process.env.PIFORGE_TASK_CONTRACT_GATE = "";
  assert.equal(isGateEnabled(), true);
  if (previous === undefined) delete process.env.PIFORGE_TASK_CONTRACT_GATE;
  else process.env.PIFORGE_TASK_CONTRACT_GATE = previous;
});

test("闸门关闭时：坏契约也放行，且根本不读盘", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-"));
  const file = contractPathFor(cwd, "t1");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{ nope", "utf8");

  // 对照：开着就被拒
  assert.equal(checkTaskContractGate({ cwd, taskId: "t1" }).code, "E_CONTRACT_JSON");

  // 关闭：不读文件、不拒绝 —— 等价于「关闭后不会因为这个原因拦截 spawn」
  const off = checkTaskContractGate({ cwd, taskId: "t1", gateEnabled: false });
  assert.equal(off.ok, true);
  assert.equal(off.read, false);
});
