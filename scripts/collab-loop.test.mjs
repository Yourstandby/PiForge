/**
 * 锁住协作 loop 的裁决顺序：熔断 > 分发 > 等提交 > 闸门 > 合流 > 集成 > 交人。
 * 顺序错了会出现「空集合永远满足 all」这类假绿（没有切片也能判成可以合并）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_INTEGRATION_VERIFY, decideNext, dispatchEntries, integrationCommands, runPool } from "./collab-loop.mjs";
import { parseContract } from "./task-contract.mjs";

const slice = (over = {}) => ({ id: "w1", hasWorktree: true, dirty: false, commits: 1, gateRan: true, gateOk: true, failures: 0, ...over });

test("没有切片 = 契约错了，不是派活阶段", () => {
  assert.equal(decideNext({ slices: [] }).action, "stalled");
});

test("熔断优先于一切：失败率到线就停，不重派", () => {
  const verdict = decideNext({ slices: [slice({ failures: 1 }), slice({ id: "w2", failures: 1 })], failureRatio: 0.5 });
  assert.equal(verdict.action, "stalled");
  assert.deepEqual(verdict.ids, ["w1", "w2"]);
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
