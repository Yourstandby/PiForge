// 分数 = 通过用例数 - 3 * 失败用例数；跑不起来一律 0。
// 硬闸：frozen 文件哈希 / target 与 .pi/baseline.json 不一致直接判 0（判据归宿主，不靠自觉）。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { baselineFromFiles, checkGuard } from "../agent-host/loop-guard.ts";

const cwd = process.cwd();
let search = {};
let baseline = { target: null, hashes: {} };
try {
  search = JSON.parse(readFileSync(join(cwd, ".pi", "search.json"), "utf8"));
  baseline = JSON.parse(readFileSync(join(cwd, ".pi", "baseline.json"), "utf8"));
} catch (error) {
  console.error("[guard] 读不到 search.json 或 baseline.json：" + error.message);
  console.log("metric: 0");
  process.exit(0);
}

const frozen = search.frozen ?? [];
const files = [...new Set([...frozen, ...Object.keys(baseline.hashes ?? {})])];
const actual = baselineFromFiles(cwd, files);
const guard = checkGuard({
  target: search.target,
  baselineTarget: baseline.target,
  frozen,
  expectedHashes: baseline.hashes ?? {},
  actualHashes: actual,
});
if (!guard.ok) {
  console.error("[guard] " + guard.violations.join(" | "));
  console.log("metric: 0");
  process.exit(0);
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
const score = ran ? pass - 3 * fail : 0;
console.log("metric: " + score);
console.error("pass=" + pass + " fail=" + fail);
process.exit(0);
