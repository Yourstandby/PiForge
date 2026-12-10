/**
 * 锁住协作 loop 的裁决顺序：熔断 > 分发 > 等提交 > 闸门 > 合流 > 集成 > 交人。
 * 顺序错了会出现「空集合永远满足 all」这类假绿（没有切片也能判成可以合并）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { DEFAULT_INTEGRATION_VERIFY, attributeConflicts, buildStatusReport, decideNext, dispatchEntries, integrationCommands, replanContract, runPool, selectGateTargets, sliceWorktreeDir, suggestReplan } from "./collab-loop.mjs";
import { checkContract, parseContract } from "./task-contract.mjs";

const slice = (over = {}) => ({ id: "w1", hasWorktree: true, dirty: false, commits: 1, gateRan: true, gateOk: true, failures: 0, ...over });

test("没有切片 = 契约错了，不是派活阶段", () => {
  assert.equal(decideNext({ slices: [] }).action, "stalled");
});

test("熔断：大面积同时红才停，单片红只是 needs-fix（否则 --retry-failed 没机会用）", () => {
  const mass = decideNext({ slices: [slice({ failures: 1 }), slice({ id: "w2", failures: 1 })], failureRatio: 0.5 });
  assert.equal(mass.action, "stalled");
  assert.deepEqual(mass.ids, ["w1", "w2"]);
  const single = decideNext({ slices: [slice({ gateOk: false, failures: 1 }), slice({ id: "w2" })], failureRatio: 0.5 });
  assert.equal(single.action, "needs-fix", "1/2 红应当允许重试那一片");
  assert.deepEqual(single.ids, ["w1"]);
});

test("单片重试到上限就停：重派同一契约只会重复同一个错", () => {
  const verdict = decideNext({ slices: [slice({ gateOk: false, failures: 3 }), slice({ id: "w2" })], failureRatio: 0.5 });
  assert.equal(verdict.action, "stalled");
  assert.deepEqual(verdict.ids, ["w1"]);
});

test("没建树先分发；有树但没提交先等提交", () => {
  assert.equal(decideNext({ slices: [slice({ hasWorktree: false })] }).action, "dispatch");
  assert.equal(decideNext({ slices: [slice({ commits: 0 })] }).action, "await-commit");
});

test("草稿不许进闸门：脏树一律先等提交", () => {
  assert.equal(decideNext({ slices: [slice({ dirty: true, gateRan: false })] }).action, "await-commit");
});

test("提交了没验 → gate；验了红 → needs-fix", () => {
  assert.equal(decideNext({ slices: [slice({ gateRan: false })] }).action, "gate");
  // failureRatio 必须大于 1 才是「永不熔断」：0.99 时 1/1 = 1 已经到线，会先判 stalled。
  const broken = decideNext({ slices: [slice({ gateOk: false, failures: 1 })], failureRatio: 2 });
  assert.equal(broken.action, "needs-fix");
  assert.deepEqual(broken.ids, ["w1"]);
});

test("全绿 → merge；合并后 → 集体验证 → complete", () => {
  assert.equal(decideNext({ slices: [slice()] }).action, "merge");
  assert.equal(decideNext({ slices: [slice()], mergedAt: Date.now() }).action, "verify-integration");
  assert.equal(decideNext({ slices: [slice()], mergedAt: Date.now(), integratedAt: Date.now() }).action, "complete");
});

test("派活清单带齐四件套：目录 / 分支 / SCOPE / 验收命令", () => {
  const contract = parseContract(JSON.stringify({
    taskId: "t1",
    slices: [{ id: "w1", paths: ["lib/render/"], verify: ["npm run verify -- --precommit"], brief: "只改 lib/render" }],
  }), "test");
  const [entry] = dispatchEntries("/work/PiForge", contract);
  assert.equal(entry.id, "w1");
  assert.equal(entry.branch, "worker/t1/w1");
  // normalizePath 去尾斜杠：lib/render/ → lib/render，前缀语义不丢（check-diff-scope 按前缀匹配）。
  assert.equal(entry.scope, "lib/render");
  assert.deepEqual(entry.verify, ["npm run verify -- --precommit"]);
  assert.equal(entry.buildTag, "w1");
});

test("没写 verify 的切片给默认闸门：不写不等于不验", () => {
  const contract = parseContract(JSON.stringify({ taskId: "t2", slices: [{ id: "w1", paths: ["a/"] }] }), "test");
  assert.deepEqual(dispatchEntries("/r", contract)[0].verify, ["npm run verify -- --precommit"]);
});

test("集成验证命令：契约 > 兜底，CLI 覆盖一切（但绝不读 slice.verify）", () => {
  const bare = parseContract(JSON.stringify({ taskId: "t3", slices: [{ id: "w1", paths: ["a/"], verify: ["npm run lint"] }] }), "test");
  assert.deepEqual(integrationCommands(bare), [DEFAULT_INTEGRATION_VERIFY], "契约没写就用兜底，不能退回 slice.verify");
  const own = parseContract(JSON.stringify({ taskId: "t4", integrationVerify: ["npm run verify -- --full"], slices: [{ id: "w1", paths: ["a/"] }] }), "test");
  assert.deepEqual(integrationCommands(own), ["npm run verify -- --full"]);
  assert.deepEqual(integrationCommands(own, "--cmd 自定命令"), ["--cmd 自定命令"], "CLI 只取第一条，不做拼接");
});

test("runPool：并发不超限、结果按输入顺序、空数组安全", async () => {
  let running = 0;
  let peak = 0;
  const items = [30, 10, 20, 5];
  const out = await runPool(items, 2, async (delay, index) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, delay));
    running -= 1;
    return index;
  });
  assert.equal(peak <= 2, true, "并发峰值 " + peak + " 超过 limit=2");
  assert.deepEqual(out, [0, 1, 2, 3], "结果必须按输入顺序，不能被完成顺序打乱");
  assert.deepEqual(await runPool([], 4, async () => 1), []);
});

test("runPool 的 limit 小于 1 或大于项数时被夹紧，不死锁", async () => {
  const slow = await runPool([1, 2, 3], 0, async (n) => n);
  assert.deepEqual(slow, [1, 2, 3]);
  const wide = await runPool([1, 2], 99, async (n) => n * 2);
  assert.deepEqual(wide, [2, 4]);
});

test("切片工作树目录带 taskId：两个任务各有一个 w1 也不撞车", () => {
  const a = sliceWorktreeDir("/work/PiForge", "task-a", "w1");
  const b = sliceWorktreeDir("/work/PiForge", "task-b", "w1");
  assert.notEqual(a, b, "只用 slice.id 会让两个任务抢同一个目录");
  assert.equal(a, path.resolve("/work/PiForge-task-a-w1"));
  assert.equal(sliceWorktreeDir("/work/PiForge", "t1", "w1"), path.resolve("/work/PiForge-t1-w1"));
});

test("合流冲突归因：文件映射回声明者，没声明过的单独标出来", () => {
  const contract = parseContract(JSON.stringify({
    taskId: "t9",
    slices: [
      { id: "w1", paths: ["lib/render"] },
      { id: "w2", paths: ["components/preview/"] },
    ],
  }), "test");
  const rows = attributeConflicts(contract, [{ id: "w2", files: ["lib/render/table.ts", "app/page.tsx"] }]);
  assert.deepEqual(rows[0], { id: "w2", file: "lib/render/table.ts", owner: "w1" });
  assert.equal(rows[1].owner, "", "没人声明过的文件 = 漏声明，不能算到冲突方头上");
});

test("重切建议：越界改动的文件给出可执行的 paths 迁移（from → to）", () => {
  const contract = parseContract(JSON.stringify({
    taskId: "t10",
    slices: [{ id: "w1", paths: ["lib/render"] }, { id: "w2", paths: ["components/preview"] }],
  }), "test");
  const [move] = suggestReplan(contract, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.equal(move.kind, "move-ownership");
  assert.equal(move.from, "w1");
  assert.equal(move.to, "w2");
  assert.match(move.text, /挪给 w2/, "建议必须点名改哪一侧，不能只说「有冲突」");
});

test("重切建议：没人声明 = 漏声明；自己声明自己改 = 另一侧越界", () => {
  const contract = parseContract(JSON.stringify({
    taskId: "t11",
    slices: [{ id: "w1", paths: ["lib/render"] }, { id: "w2", paths: ["components/preview"] }],
  }), "test");
  assert.equal(suggestReplan(contract, [{ id: "w1", file: "app/page.tsx", owner: "" }])[0].kind, "declare-missing");
  assert.equal(suggestReplan(contract, [{ id: "w1", file: "lib/render/a.ts", owner: "w1" }])[0].kind, "self-conflict");
});

test("重切建议：两个切片声明了同一路径说明契约本身漂移了", () => {
  const contract = parseContract(JSON.stringify({
    taskId: "t12",
    slices: [{ id: "w1", paths: ["lib/"] }, { id: "w2", paths: ["lib/"] }],
  }), "test");
  assert.equal(suggestReplan(contract, [{ id: "w1", file: "lib/a.ts", owner: "w1" }])[0].kind, "split-file");
});

test("status --json 的字段稳定：不含时间细节、带 next（编排器要解析它）", () => {
  const contract = parseContract(JSON.stringify({
    taskId: "t13",
    integrationBranch: "integration/t13",
    slices: [{ id: "w1", paths: ["a"] }],
  }), "test");
  const report = buildStatusReport({ contract, slices: [slice()], state: { mergedAt: 0, integratedAt: 0 } });
  assert.deepEqual(Object.keys(report), ["schema", "taskId", "integrationBranch", "slices", "mergedAt", "integratedAt", "replanNeeded", "next"]);
  assert.equal(report.next.action, "merge");
  assert.equal(report.schema, 1);
});

test("--retry-failed 只选上次红的；没有红片时是空集（不是参数错）", () => {
  const entries = [{ id: "w1" }, { id: "w2" }];
  const slices = { w1: { gate: { ok: true } }, w2: { gate: { ok: false } } };
  assert.deepEqual(selectGateTargets(entries, { retryFailed: true, slices }).map((row) => row.id), ["w2"]);
  assert.deepEqual(selectGateTargets(entries, { retryFailed: true, slices: { w1: {}, w2: {} } }), []);
  assert.equal(selectGateTargets(entries, {}).length, 2);
  assert.deepEqual(selectGateTargets(entries, { onlyId: "w1", retryFailed: true, slices }).map((row) => row.id), ["w1"], "显式切片优先于 retry 过滤");
});

test("replan：漏声明的文件补给实际改它的切片，且改完仍能过契约校验", () => {
  const raw = {
    version: 1, taskId: "t20", requirement: "r",
    slices: [
      { id: "w1", paths: ["lib/render"], verify: ["a"], custom: "keep" },
      { id: "w2", paths: ["components/preview"], verify: ["b"] },
    ],
  };
  const result = replanContract(raw, [{ id: "w1", file: "app/page.tsx", owner: "" }]);
  assert.deepEqual(result.edits, [{ sliceId: "w1", add: ["app/page.tsx"], remove: [] }]);
  assert.equal(result.raw.slices[0].custom, "keep", "未知字段必须保留：parseContract 会丢掉它们，用它写回等于删别人的东西");
  assert.equal(raw.slices[0].paths.length, 1, "不能改进来的对象");
  assert.deepEqual(checkContract(parseContract(JSON.stringify(result.raw))).errors, []);
});

test("replan：声明精确到文件才机械迁移（from 移除、to 新增）", () => {
  const raw = { taskId: "t21", slices: [
    { id: "w1", paths: ["lib/render/table.ts", "lib/render/util.ts"], verify: ["a"] },
    { id: "w2", paths: ["components/preview"], verify: ["b"] },
  ] };
  const result = replanContract(raw, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.deepEqual(result.manual, []);
  assert.deepEqual(result.raw.slices[0].paths, ["lib/render/util.ts"]);
  assert.deepEqual(result.raw.slices[1].paths, ["components/preview", "lib/render/table.ts"]);
  assert.deepEqual(checkContract(parseContract(JSON.stringify(result.raw))).errors, [], "自动改完的契约必须能过校验");
});

test("replan：移除后切片会变空 → 转人工，且不留半套 add（否则两片都声明同一文件）", () => {
  const raw = { taskId: "t26", slices: [
    { id: "w1", paths: ["lib/render/table.ts"] },
    { id: "w2", paths: ["components/preview"] },
  ] };
  const result = replanContract(raw, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.deepEqual(result.edits, [], "必然不成立的契约不该生成");
  assert.equal(result.manual[0].kind, "empty-after-move");
  assert.deepEqual(result.raw.slices[0].paths, ["lib/render/table.ts"], "原契约不能被动");
  assert.deepEqual(result.raw.slices[1].paths, ["components/preview"], "add 侧必须一起回退");
});

test("replan：祖先目录声明不自动切 —— 前缀表达不了「这个目录里除它以外」", () => {
  const raw = { taskId: "t22", slices: [
    { id: "w1", paths: ["lib/render"] },
    { id: "w2", paths: ["components/preview"] },
  ] };
  const result = replanContract(raw, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.deepEqual(result.edits, [], "切不准就不该动契约");
  assert.equal(result.manual[0].kind, "move-ownership");
  assert.match(result.manual[0].reason, /前缀声明/);
});

test("replan：两片都声明 / 另一侧未声明 → 全部进 manual", () => {
  const drift = { taskId: "t23", slices: [{ id: "w1", paths: ["lib/"] }, { id: "w2", paths: ["lib/"] }] };
  assert.equal(replanContract(drift, [{ id: "w1", file: "lib/a.ts", owner: "w1" }]).manual[0].kind, "split-file");
  const selfOnly = { taskId: "t24", slices: [{ id: "w1", paths: ["lib/render"] }, { id: "w2", paths: ["components/"] }] };
  assert.equal(replanContract(selfOnly, [{ id: "w1", file: "lib/render/a.ts", owner: "w1" }]).manual[0].kind, "self-conflict");
});

test("replan：同一文件的重复建议合并，不产生重复路径", () => {
  // app/boot.ts 必须落在 w2 声明之外（w2 声明的是 api/），否则它不算「漏声明」。
  const raw = { taskId: "t25", slices: [{ id: "w1", paths: ["lib/"] }, { id: "w2", paths: ["api/"] }] };
  const result = replanContract(raw, [
    { id: "w2", file: "app/boot.ts", owner: "" },
    { id: "w2", file: "app/boot.ts", owner: "" },
  ]);
  assert.equal(result.edits.length, 1);
  assert.deepEqual(result.raw.slices[1].paths, ["api/", "app/boot.ts"]);
});

test("合流冲突后必须先重切契约：needs-replan 优先于熔断和分发", () => {
  const verdict = decideNext({ replanNeeded: true, replanIds: ["w2"], slices: [], failureRatio: 0.5 });
  assert.equal(verdict.action, "needs-replan");
  assert.deepEqual(verdict.ids, ["w2"]);
});
