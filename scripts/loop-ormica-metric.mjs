// 分数 = 通过用例数 - 3 * 失败用例数；跑不起来一律 0。只跑与本次改动相关的 loop 测试。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const files = [
  "agent-host/loop-tick.test.ts",
  "agent-host/loop-driver.test.ts",
  "agent-host/loop-iteration.test.ts",
  "agent-host/loop-ormica.test.ts",
].filter((f) => existsSync(f));

const res = spawnSync(process.execPath, ["--test", "--test-force-exit", ...files], {
  cwd: process.cwd(),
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
