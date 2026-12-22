// 分数 = 通过用例数 - 3 * 失败用例数；跑不起来一律 0。
// 硬闸（判据归宿主，不靠自觉）：
//   1. .pi/search.json 的 target 必须等于 git 里 scripts/loop-ormica-baseline.json 的 target
//   2. frozen 文件哈希必须等于 baseline
//   3. frozen 文件与 baseline 本身在工作区不能有未提交改动（git diff HEAD）
//   4. loop-ormica.test.ts 只许追加，不许改/删已有行（人工修测试时 PIFORGE_ALLOW_TEST_EDITS=1）
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { baselineFromFiles, checkAppendOnly, checkGuard, checkNewTestSubstance, importedSymbolsFromTest } from "../agent-host/loop-guard.ts";

const cwd = process.cwd();
const baselineFile = "scripts/loop-ormica-baseline.json";
const testFile = "agent-host/loop-ormica.test.ts";
function zero(reasons) {
  for (const reason of reasons) console.error("[guard] " + reason);
  console.log("metric: 0");
  process.exit(0);
}

let search;
let baseline;
try {
  search = JSON.parse(readFileSync(join(cwd, ".pi", "search.json"), "utf8"));
  baseline = JSON.parse(readFileSync(join(cwd, baselineFile), "utf8"));
} catch (error) {
  zero(["读不到 search.json 或 " + baselineFile + "：" + error.message]);
}

const frozen = search.frozen ?? [];
const files = [...new Set([...frozen, ...Object.keys(baseline.hashes ?? {})])];
const guard = checkGuard({
  target: search.target,
  baselineTarget: baseline.target,
  frozen,
  expectedHashes: baseline.hashes ?? {},
  actualHashes: baselineFromFiles(cwd, files),
});
if (!guard.ok) zero(guard.violations);

const gitDiff = spawnSync("git", ["diff", "--name-only", "HEAD", "--", ...frozen, baselineFile], {
  cwd,
  encoding: "utf8",
});
if (gitDiff.status !== 0) zero(["git diff 失败：" + (gitDiff.stderr ?? "").trim()]);
const dirty = (gitDiff.stdout ?? "").split(/\r?\n/).filter((line) => line.trim().length > 0);
if (dirty.length > 0) zero(["判据文件有未提交改动：" + dirty.join(", ")]);

if (process.env.PIFORGE_ALLOW_TEST_EDITS !== "1") {
  const before = spawnSync("git", ["show", "HEAD:" + testFile], { cwd, encoding: "utf8" });
  if (before.status === 0 && existsSync(join(cwd, testFile))) {
    const after = readFileSync(join(cwd, testFile), "utf8");
    const appendOnly = checkAppendOnly(before.stdout ?? "", after);
    if (!appendOnly.ok) zero(appendOnly.violations.slice(0, 5));
    const substance = checkNewTestSubstance(before.stdout ?? "", after, importedSymbolsFromTest(after));
    if (!substance.ok) zero(substance.violations.slice(0, 5));
  }
}

const tests = [
  "agent-host/loop-tick.test.ts",
  "agent-host/loop-driver.test.ts",
  "agent-host/loop-iteration.test.ts",
  "agent-host/loop-ormica.test.ts",
].filter((f) => existsSync(join(cwd, f)));

const res = spawnSync(process.execPath, ["--test", "--test-force-exit", ...tests], {
  cwd,
  encoding: "utf8",
  timeout: 110_000,
});
const out = (res.stdout ?? "") + (res.stderr ?? "");
const pass = Number(/^ℹ pass (\d+)/m.exec(out)?.[1] ?? 0);
const fail = Number(/^ℹ fail (\d+)/m.exec(out)?.[1] ?? 0);
const ran = /^ℹ pass/m.test(out);
console.log("metric: " + (ran ? pass - 3 * fail : 0));
console.error("pass=" + pass + " fail=" + fail);
process.exit(0);
