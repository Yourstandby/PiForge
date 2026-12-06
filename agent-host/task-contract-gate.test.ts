import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkTaskContractGate,
  contractPathFor,
  discoverContracts,
  evaluateTaskContract,
  extractTaskPaths,
  isGateEnabled,
  matchSlicesByPaths,
  mentionsId,
  pathsOverlap,
  readActivePointer,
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

// ---- 自动归属：不猜时间戳，只看契约声明的 paths ----

function writeContract(cwd: string, taskId: string, slices: unknown[]) {
  const file = contractPathFor(cwd, taskId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ taskId, slices }), "utf8");
  return file;
}

const goodSlice = (id: string, paths: string[]) => ({ id, paths, verify: ["test -f " + paths[0]] });

test("extractTaskPaths 取带 / 的路径，排除元数据目录", () => {
  const paths = extractTaskPaths("改 lib/a.ts 和 docs/x.md；参考 .pi/tasks/t1/contract.json，别碰 node_modules/foo");
  assert.deepEqual(paths.sort(), ["docs/x.md", "lib/a.ts"]);
  assert.deepEqual(extractTaskPaths("加一行 hello"), []);
});

test("matchSlicesByPaths 把每个路径归到覆盖它的 slice", () => {
  const raw = JSON.stringify({ slices: [goodSlice("w1", ["lib/"]), goodSlice("w2", ["docs/"])] });
  assert.deepEqual(matchSlicesByPaths(raw, ["lib/a.ts"]), { slices: ["w1"], uncovered: [] });
  assert.deepEqual(matchSlicesByPaths(raw, ["lib/a.ts", "docs/x.md"]).slices.sort(), ["w1", "w2"]);
  assert.deepEqual(matchSlicesByPaths(raw, ["lib/a.ts", "scripts/x.mjs"]).uncovered, ["scripts/x.mjs"]);
  assert.deepEqual(matchSlicesByPaths(raw, []), { slices: [], uncovered: [] });
});

test("没有契约时放行（不打断老用法）", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  const verdict = checkTaskContractGate({ cwd, task: "改 lib/a.ts", gateEnabled: true });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.read, false);
});

test("一份契约 + 路径唯一命中 → 自动用它的契约校验", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  writeContract(cwd, "t1", [goodSlice("w1", ["lib/"]), goodSlice("w2", ["docs/"])]);
  const verdict = checkTaskContractGate({ cwd, task: "在 lib/a.ts 里加一个函数", gateEnabled: true });
  assert.equal(verdict.ok, true, verdict.message);
  assert.equal(verdict.read, true);
});

test("路径覆盖同一契约的多片 → E_CROSS_SLICE", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  writeContract(cwd, "t1", [goodSlice("w1", ["lib/"]), goodSlice("w2", ["docs/"])]);
  const verdict = checkTaskContractGate({ cwd, task: "同时改 lib/a.ts 和 docs/x.md", gateEnabled: true });
  assert.equal(verdict.code, "E_CROSS_SLICE");
});

test("路径落在两张契约 → E_CONTRACT_AMBIGUOUS（不猜）", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  writeContract(cwd, "t1", [goodSlice("w1", ["lib/"])]);
  writeContract(cwd, "t2", [goodSlice("w1", ["lib/"])]);
  const verdict = checkTaskContractGate({ cwd, task: "改 lib/a.ts", gateEnabled: true });
  assert.equal(verdict.code, "E_CONTRACT_AMBIGUOUS");
});

test("有契约但路径不在里面 → E_CONTRACT_NO_MATCH", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  writeContract(cwd, "t1", [goodSlice("w1", ["lib/"])]);
  const verdict = checkTaskContractGate({ cwd, task: "改 scripts/x.mjs", gateEnabled: true });
  assert.equal(verdict.code, "E_CONTRACT_NO_MATCH");
});

test("task 里没有路径 → E_NO_TASK_PATHS（brief 没写清范围就不放行）", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  writeContract(cwd, "t1", [goodSlice("w1", ["lib/"])]);
  const verdict = checkTaskContractGate({ cwd, task: "把那个东西改好", gateEnabled: true });
  assert.equal(verdict.code, "E_NO_TASK_PATHS");
});

test("active.json 指针优先；指向不存在的契约要报错", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-gate-auto-"));
  writeContract(cwd, "t1", [goodSlice("w1", ["lib/"])]);
  writeContract(cwd, "t2", [goodSlice("w1", ["docs/"])]);
  writeFileSync(path.join(cwd, ".pi", "tasks", "active.json"), JSON.stringify({ taskId: "t2" }), "utf8");
  assert.equal(readActivePointer(cwd), "t2");
  assert.equal(discoverContracts(cwd).length, 2);

  // 路径落在 t1，但指针指 t2 → 指针优先，按 t2 校验（docs 不覆盖 lib，值不匹配无所谓，读的是 t2）
  const byPointer = checkTaskContractGate({ cwd, task: "改 lib/a.ts", gateEnabled: true });
  assert.equal(byPointer.read, true);

  writeFileSync(path.join(cwd, ".pi", "tasks", "active.json"), JSON.stringify({ taskId: "ghost" }), "utf8");
  const stale = checkTaskContractGate({ cwd, task: "改 lib/a.ts", gateEnabled: true });
  assert.equal(stale.code, "E_CONTRACT_MISSING");
});
