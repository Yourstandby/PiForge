import test from "node:test";
import assert from "node:assert/strict";
import {
  checkVerifyPolicy,
  classifyVerifyCommand,
  splitCommand,
} from "./verify-policy.ts";

test("允许仓库已有的验证入口", () => {
  for (const command of [
    "node --test agent-host/project-plan.test.ts",
    "node --test --test-force-exit agent-host/loop-tick.test.ts",
    "npx tsc --noEmit",
    "npm run lint",
    "npm run task:check",
    "npm run verify -- --changed",
    "npm run verify -- --fast",
    "npm run verify -- --precommit",
    "node scripts/check-diff-scope.mjs",
    "node scripts/task-contract.mjs validate .pi/tasks/t1/contract.json",
  ]) {
    const verdict = classifyVerifyCommand(command);
    assert.equal(verdict.allowed, true, `应该允许：${command}（${verdict.code} ${verdict.reason}）`);
    assert.ok(verdict.argv && verdict.argv.length > 0);
  }
});

test("--full 只在 integration 阶段允许", () => {
  const task = classifyVerifyCommand("npm run verify -- --full", "task");
  assert.equal(task.allowed, false);
  assert.equal(task.code, "E_FULL_IN_TASK_SCOPE");

  const integration = classifyVerifyCommand("npm run verify -- --full", "integration");
  assert.equal(integration.allowed, true);
});

test("npm run verify 必须显式带档位", () => {
  const verdict = classifyVerifyCommand("npm run verify");
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, "E_VERIFY_NO_SCOPE");
});

test("会挂住的命令一律拒——这类故障最难查", () => {
  const cases: Array<[string, string]> = [
    ["npm run dev", "E_INTERACTIVE"],
    ["npm run dev:electron", "E_INTERACTIVE"],
    ["npm run verify --changed --watch", "E_INTERACTIVE"],
    ["node --test x.test.ts --watch", "E_INTERACTIVE"],
    ["node -e \"process.exit(0)\"", "E_INLINE_SCRIPT"],
    ["node --test x.test.ts > out.txt", "E_REDIRECT"],
  ];
  for (const [command, code] of cases) {
    const verdict = classifyVerifyCommand(command);
    assert.equal(verdict.allowed, false, `应该拒绝：${command}`);
    assert.equal(verdict.code, code, `${command} 的拒绝码`);
  }
});

test("npm test 跑全量被拒：并行切片会互相干扰", () => {
  const verdict = classifyVerifyCommand("npm test");
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, "E_TOO_BROAD");
});

test("白名单外的一切都拒，包括看似无害的", () => {
  for (const command of ["ls -la", "bash -lc 'make'", "npx jest", "curl https://x", "git status"]) {
    const verdict = classifyVerifyCommand(command);
    assert.equal(verdict.allowed, false, `应该拒绝：${command}`);
    assert.equal(verdict.code, "E_NOT_WHITELISTED");
  }
});

test("空命令被拒", () => {
  assert.equal(classifyVerifyCommand("").code, "E_VERIFY_EMPTY");
  const report = checkVerifyPolicy([]);
  assert.equal(report.ok, false);
  assert.equal(report.rejections[0]?.code, "E_VERIFY_EMPTY");
});

test("参数解析尊重引号", () => {
  assert.deepEqual(splitCommand('node --test "a b.test.ts"'), ["node", "--test", "a b.test.ts"]);
  assert.deepEqual(splitCommand("node --test 'c d.test.ts'"), ["node", "--test", "c d.test.ts"]);
  assert.deepEqual(splitCommand("  node   --test  x  "), ["node", "--test", "x"]);
});

test("批量判定：一条不合格就整体不合格", () => {
  const ok = checkVerifyPolicy(["node --test a.test.ts", "npx tsc --noEmit"]);
  assert.equal(ok.ok, true);
  const bad = checkVerifyPolicy(["node --test a.test.ts", "npm run dev"]);
  assert.equal(bad.ok, false);
  assert.equal(bad.rejections.length, 1);
  assert.equal(bad.rejections[0]?.command, "npm run dev");
});
