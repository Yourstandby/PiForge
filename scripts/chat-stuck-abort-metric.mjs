// 分数 = 通过用例数 - 3 * 失败用例数；新增回归用例缺失或跑不起来一律 0。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const cwd = process.cwd();
const testFile = "agent-host/rpc-stuck-abort.test.ts";
if (!existsSync(join(cwd, testFile))) {
  console.error("[metric] missing " + testFile);
  console.log("metric: 0");
  process.exit(0);
}

const files = [
  "agent-host/rpc-manager.test.ts",
  "agent-host/rpc-stuck-abort.test.ts",
  "hooks/agent-session/use-session-commands.test.ts",
  "hooks/agent-session/session-busy.test.ts",
];
const run = spawnSync(
  process.execPath,
  ["--test", "--test-force-exit", "--test-reporter=tap", ...files],
  { cwd, encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL" }
);
const out = (run.stdout ?? "") + "\n" + (run.stderr ?? "");
const pass = Number((out.match(/^# pass (\d+)/m) ?? [])[1] ?? 0);
const fail = Number((out.match(/^# fail (\d+)/m) ?? [])[1] ?? 0);
const score = fail === 0 && run.status !== 0 ? 0 : pass - 3 * fail;
if (fail > 0 || run.status !== 0) {
  console.error(out.split(/\r?\n/).filter((line) => /^not ok |^# (pass|fail) /.test(line)).slice(0, 20).join("\n"));
}
console.log("metric: " + Math.max(0, score));
console.log("pass=" + pass + " fail=" + fail);
