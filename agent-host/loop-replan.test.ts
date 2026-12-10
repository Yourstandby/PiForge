/**
 * 锁住重切契约的三条判据：只切能切准的、空了就整体回退、未知字段不许丢。
 * 这些函数在 loop 死在合流冲突之后由人调用，判据错了会直接改坏契约。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { replanContract, selectGateTargets, suggestReplan } from "./loop-replan.ts";

const slicesOf = (raw: Record<string, unknown>) => raw.slices as Array<{ id: string; paths: string[]; custom?: string }>;

test("重切建议：越界改动的文件给出可执行的 paths 迁移（from → to）", () => {
  const contract = { slices: [{ id: "w1", paths: ["lib/render"] }, { id: "w2", paths: ["components/preview"] }] };
  const [move] = suggestReplan(contract, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.equal(move?.kind, "move-ownership");
  assert.equal(move?.from, "w1");
  assert.equal(move?.to, "w2");
  assert.match(move?.text ?? "", /挪给 w2/, "建议必须点名改哪一侧，不能只说「有冲突」");
});

test("重切建议：没人声明 = 漏声明；自己声明自己改 = 另一侧越界", () => {
  const contract = { slices: [{ id: "w1", paths: ["lib/render"] }, { id: "w2", paths: ["components/preview"] }] };
  assert.equal(suggestReplan(contract, [{ id: "w1", file: "app/page.tsx" }])[0]?.kind, "declare-missing");
  assert.equal(suggestReplan(contract, [{ id: "w1", file: "lib/render/a.ts", owner: "w1" }])[0]?.kind, "self-conflict");
});

test("重切建议：两个切片声明了同一路径说明契约本身漂移了", () => {
  const contract = { slices: [{ id: "w1", paths: ["lib/"] }, { id: "w2", paths: ["lib/"] }] };
  assert.equal(suggestReplan(contract, [{ id: "w1", file: "lib/a.ts", owner: "w1" }])[0]?.kind, "split-file");
});

test("replan：漏声明的文件补给实际改它的切片，且保留未知字段", () => {
  const raw = { version: 1, slices: [{ id: "w1", paths: ["lib/render"], custom: "keep" }, { id: "w2", paths: ["components/preview"] }] };
  const result = replanContract(raw, [{ id: "w1", file: "app/page.tsx" }]);
  assert.deepEqual(result.edits, [{ sliceId: "w1", add: ["app/page.tsx"], remove: [] }]);
  assert.equal(slicesOf(result.raw)[0]?.custom, "keep", "未知字段必须保留：parse 过的对象会丢掉它们");
  assert.equal(raw.slices[0]?.paths.length, 1, "不能改进来的对象");
});

test("replan：声明精确到文件才机械迁移（from 移除、to 新增）", () => {
  const raw = { slices: [
    { id: "w1", paths: ["lib/render/table.ts", "lib/render/util.ts"] },
    { id: "w2", paths: ["components/preview"] },
  ] };
  const result = replanContract(raw, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.deepEqual(result.manual, []);
  assert.deepEqual(slicesOf(result.raw)[0]?.paths, ["lib/render/util.ts"]);
  assert.deepEqual(slicesOf(result.raw)[1]?.paths, ["components/preview", "lib/render/table.ts"]);
});

test("replan：祖先目录声明不自动切 —— 前缀表达不了「这个目录里除它以外」", () => {
  const raw = { slices: [{ id: "w1", paths: ["lib/render"] }, { id: "w2", paths: ["components/preview"] }] };
  const result = replanContract(raw, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.deepEqual(result.edits, [], "切不准就不该动契约");
  assert.equal(result.manual[0]?.kind, "move-ownership");
  assert.match(result.manual[0]?.reason ?? "", /前缀声明/);
});

test("replan：移除后切片会变空 → 转人工，且不留半套 add", () => {
  const raw = { slices: [{ id: "w1", paths: ["lib/render/table.ts"] }, { id: "w2", paths: ["components/preview"] }] };
  const result = replanContract(raw, [{ id: "w2", file: "lib/render/table.ts", owner: "w1" }]);
  assert.deepEqual(result.edits, [], "必然不成立的契约不该生成");
  assert.equal(result.manual[0]?.kind, "empty-after-move");
  assert.deepEqual(slicesOf(result.raw)[0]?.paths, ["lib/render/table.ts"], "原契约不能被动");
  assert.deepEqual(slicesOf(result.raw)[1]?.paths, ["components/preview"], "add 侧必须一起回退");
});

test("replan：同一文件的重复建议合并，不产生重复路径", () => {
  const raw = { slices: [{ id: "w1", paths: ["lib/"] }, { id: "w2", paths: ["api/"] }] };
  const result = replanContract(raw, [{ id: "w2", file: "app/boot.ts" }, { id: "w2", file: "app/boot.ts" }]);
  assert.equal(result.edits.length, 1);
  assert.deepEqual(slicesOf(result.raw)[1]?.paths, ["api/", "app/boot.ts"]);
});

test("selectGateTargets：显式切片 > 只跑红的 > 全量", () => {
  const entries = [{ id: "w1" }, { id: "w2" }];
  const gateOk = (id: string) => id === "w1";
  assert.deepEqual(selectGateTargets(entries, { onlyId: "w2", retryFailed: true, gateOk }).map((row) => row.id), ["w2"]);
  assert.deepEqual(selectGateTargets(entries, { retryFailed: true, gateOk }).map((row) => row.id), ["w2"]);
  assert.deepEqual(selectGateTargets(entries, {}).map((row) => row.id), ["w1", "w2"]);
});
