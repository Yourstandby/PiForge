import assert from "node:assert/strict";
import test from "node:test";
import {
  ASSUMPTION_LIMITS,
  CONTRACT_MARKER,
  DEFAULT_BUDGET,
  STOP_LIMITS,
  checkContract,
  countAssumptions,
  evaluateStop,
  findCrossReferences,
  findCycle,
  mentionsId,
  normalizePath,
  parseContract,
  pathsOverlap,
  planMergeOrder,
  renderMarkdown,
} from "./task-contract.mjs";

const rawContract = () => ({
  version: 1,
  taskId: "task-1",
  requirement: "做点事",
  slices: [
    { id: "w1", paths: ["lib/a"], verify: ["npm run verify -- --changed"], brief: "改 lib/a 的实现", diffLines: 200 },
    { id: "w2", paths: ["lib/b"], verify: ["npm run verify -- --changed"], brief: "改 lib/b 的实现", diffLines: 100 },
  ],
  assumptions: [],
  budget: { ...DEFAULT_BUDGET },
  stop: { workers: 2, failed: 0, tokensUsed: 0, usdSpent: 0 },
});

const load = (raw) => parseContract(JSON.stringify(raw), "test");

test("normalizePath 归一斜杠与尾斜杠", () => {
  assert.equal(normalizePath("lib\\ansi.ts"), "lib/ansi.ts");
  assert.equal(normalizePath("lib/"), "lib");
  assert.equal(normalizePath(null), "");
});

test("pathsOverlap 判相等与上下级，不误判同名前缀", () => {
  assert.equal(pathsOverlap("lib", "lib"), true);
  assert.equal(pathsOverlap("lib", "lib/a.ts"), true);
  assert.equal(pathsOverlap("lib/a.ts", "lib"), true);
  assert.equal(pathsOverlap("lib", "lib2"), false);
  assert.equal(pathsOverlap("lib/a.ts", "lib/b.ts"), false);
});

test("mentionsId 按词边界匹配，w1 不命中 w10", () => {
  assert.equal(mentionsId("参考 w1 的改动", "w1"), true);
  assert.equal(mentionsId("参考 w10 的改动", "w1"), false);
  assert.equal(mentionsId("worker-1 负责", "w1"), false);
});

test("parseContract 校验 taskId 与切片 id，verify 允许单字符串", () => {
  assert.throws(() => parseContract("{}", "test"), /taskId 非法/);
  assert.throws(() => parseContract(JSON.stringify({ taskId: "t", slices: [{ id: "!!" }] }), "test"), /切片 id 非法/);
  const contract = load({
    taskId: "t",
    slices: [{ id: "w1", paths: ["lib"], verify: "npm run verify -- --changed" }],
  });
  assert.deepEqual(contract.slices[0].verify, ["npm run verify -- --changed"]);
  assert.equal(contract.integrationBranch, "integration/t");
  assert.equal(contract.slices[0].diffLines, 400);
});

test("checkContract 对自洽契约返回 ok", () => {
  const result = checkContract(load(rawContract()));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
});

test("checkContract 捕获路径相交、空验收、超预算", () => {
  const raw = rawContract();
  raw.slices[0].paths = ["lib"];
  raw.slices[1].paths = ["lib/b"];
  raw.slices[1].verify = [];
  raw.slices[1].diffLines = 900;
  const codes = checkContract(load(raw)).errors.map((item) => item.code);
  assert.ok(codes.includes("E_PATHS_OVERLAP"));
  assert.ok(codes.includes("E_VERIFY_EMPTY"));
  assert.ok(codes.includes("E_DIFF_BUDGET"));
});

test("checkContract 对 --full 只告警不阻断", () => {
  const raw = rawContract();
  raw.slices[0].verify = ["npm run verify -- --full"];
  const result = checkContract(load(raw));
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.map((item) => item.code), ["W_VERIFY_FULL"]);
});

test("禁跨片引用：brief 提到别的切片即失败，声明 dependsOn 后放行", () => {
  const raw = rawContract();
  raw.slices[0].brief = "按 w2 的接口填实现";
  assert.deepEqual(findCrossReferences(load(raw)), [{ slice: "w1", references: "w2" }]);
  assert.ok(checkContract(load(raw)).errors.some((item) => item.code === "E_CROSS_REF"));

  raw.slices[0].dependsOn = ["w2"];
  assert.deepEqual(findCrossReferences(load(raw)), []);
});

test("依赖必须存在且不成环", () => {
  const raw = rawContract();
  raw.slices[0].dependsOn = ["ghost"];
  assert.ok(checkContract(load(raw)).errors.some((item) => item.code === "E_DEP_UNKNOWN"));

  raw.slices[0].dependsOn = ["w2"];
  raw.slices[1].dependsOn = ["w1"];
  assert.deepEqual(findCycle(load(raw).slices), ["w1", "w2", "w1"]);
});

test("假设分级：致命项一律阻断，局部项超上限阻断，可自验必须记验证方式", () => {
  const fatal = rawContract();
  fatal.assumptions = [{ kind: "fatal", text: "数据模型用 JSON 还是 DB" }];
  assert.ok(checkContract(load(fatal)).errors.some((item) => item.code === "E_ASSUMPTION_FATAL"));

  const local = rawContract();
  local.assumptions = Array.from({ length: ASSUMPTION_LIMITS.local + 1 }, (_, i) => ({ kind: "local", text: "局部假设 " + i }));
  assert.ok(checkContract(load(local)).errors.some((item) => item.code === "E_ASSUMPTION_LOCAL"));

  const unverified = rawContract();
  unverified.assumptions = [{ kind: "verifiable", text: "配置项已存在" }];
  assert.ok(checkContract(load(unverified)).errors.some((item) => item.code === "E_ASSUMPTION_UNVERIFIED"));

  const verified = rawContract();
  verified.assumptions = [{ kind: "verifiable", text: "配置项已存在", verifiedBy: "grep FOO .env" }];
  assert.equal(checkContract(load(verified)).ok, true);
  assert.equal(countAssumptions(load(verified).assumptions).verifiable, 1);
});

test("planMergeOrder 依赖优先，同层按 diff 行数升序", () => {
  const order = planMergeOrder(load(rawContract()).slices).map((slice) => slice.id);
  assert.deepEqual(order, ["w2", "w1"]);

  const raw = rawContract();
  raw.slices[0].dependsOn = ["w2"];
  raw.slices[0].diffLines = 10;
  assert.deepEqual(planMergeOrder(load(raw).slices).map((slice) => slice.id), ["w2", "w1"]);
});

test("evaluateStop 只看失败率与绝对上限（基线倍数已删）", () => {
  // 基线（"人工做同样的活花多少 token"）测不出来。留着倍数字段只会得到一个
  // 永不触发的熔断器（3 × 0），所以这里直接钉死预算只有两个绝对字段。
  assert.deepEqual(Object.keys(DEFAULT_BUDGET).sort(), ["tokenCap", "usdCap"]);
  assert.equal(typeof STOP_LIMITS.replans, "undefined");

  const failure = evaluateStop({ workers: 4, failed: 2 }, DEFAULT_BUDGET);
  assert.equal(failure.stop, true);
  assert.match(failure.reasons.join(" "), /失败率/);
  assert.equal(evaluateStop({ workers: 4, failed: 1 }, DEFAULT_BUDGET).stop, false);

  const budget = { tokenCap: 2500, usdCap: 0 };
  assert.equal(evaluateStop({ tokensUsed: 2100 }, budget).stop, false);
  assert.equal(evaluateStop({ tokensUsed: 2100 }, budget).warnings.length, 1);
  assert.equal(evaluateStop({ tokensUsed: 2500 }, budget).stop, true);

  // 0 = 不设上限，不是"上限为零"
  assert.equal(evaluateStop({ tokensUsed: 999999 }, DEFAULT_BUDGET).stop, false);

  const usd = evaluateStop({ usdSpent: 6 }, { tokenCap: 0, usdCap: 6 });
  assert.equal(usd.stop, true);
});

test("renderMarkdown 带生成标记、切片表与合流顺序", () => {
  const markdown = renderMarkdown(load(rawContract()));
  assert.ok(markdown.startsWith(CONTRACT_MARKER));
  assert.match(markdown, /\| w1 \| lib\/a \|/);
  assert.match(markdown, /integration 分支：integration\/task-1/);
  assert.match(markdown, /## 合流顺序[\s\S]*- w2[\s\S]*- w1/);
});
