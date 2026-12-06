import test from "node:test";
import assert from "node:assert/strict";
import {
  applyVerifyOutcome,
  extractFailingTests,
  fingerprintFailures,
  normalizeOutput,
  runVerify,
  type CommandOutcome,
  type CommandRunResult,
  type CommandRunner,
} from "./verify-runner.ts";
import { emptyPlan, markRunning, newNode, type ProjectPlan } from "./project-plan.ts";

function outcome(patch: Partial<CommandOutcome> = {}): CommandOutcome {
  return {
    command: "node --test agent-host/x.test.ts",
    argv: ["node", "--test", "agent-host/x.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
    ...patch,
  };
}

function planOf(): ProjectPlan {
  return { ...emptyPlan({ projectId: "p1", requirement: "r", now: 1 }), nodes: [newNode({ taskId: "a" })] };
}

test("规范化抹掉耗时、绝对路径前缀和行列号——否则同一个错误每次都算出不同指纹", () => {
  const left = normalizeOutput("✖ 用例A (1.20ms)\n  at D:\\Pi\\a\\x.test.ts:12:5\n");
  const right = normalizeOutput("✖ 用例A (9.90ms)\n  at E:\\other\\x.test.ts:30:9\n");
  assert.equal(left, right);
  assert.ok(!left.includes("1.20ms"), "耗时必须被抹掉");
  assert.ok(!left.includes("D:\\"), "绝对路径前缀必须被抹掉");
  assert.ok(left.includes(":L:C"), "行列号应归一成 L:C");
});

test("失败用例名能同时从 spec reporter 和 TAP 提取", () => {
  const spec = extractFailingTests("  ✖ 拆了还是不行 (0.83ms)\n  ✖ 另一个用例\n");
  assert.deepEqual(spec, ["另一个用例", "拆了还是不行"].sort());
  const tap = extractFailingTests("not ok 3 - 老格式用例\n");
  assert.deepEqual(tap, ["老格式用例"]);
});

test("指纹稳定：同一错误不同耗时/路径 -> 相同", () => {
  const a = fingerprintFailures([
    outcome({ stdout: "✖ 用例A (1.20ms)\n  at D:\\Pi\\a\\x.test.ts:12:5\n" }),
  ]);
  const b = fingerprintFailures([
    outcome({ stdout: "✖ 用例A (9.90ms)\n  at E:\\other\\x.test.ts:30:9\n" }),
  ]);
  assert.equal(a, b);
  assert.equal(a.length, 16);
});

test("指纹区分：不同失败用例 -> 不同", () => {
  const a = fingerprintFailures([outcome({ stdout: "✖ 用例A\n" })]);
  const b = fingerprintFailures([outcome({ stdout: "✖ 用例B\n" })]);
  assert.notEqual(a, b);
});

test("全绿没有指纹", () => {
  assert.equal(fingerprintFailures([outcome({ exitCode: 0, stdout: "✔ ok" })]), "");
});

test("runVerify 全绿返回 ok", async () => {
  const run: CommandRunner = async () => ({ exitCode: 0, stdout: "✔ 1 passed", stderr: "", timedOut: false });
  const result = await runVerify(["node --test a.test.ts"], { cwd: "/repo", run });
  assert.equal(result.ok, true);
  assert.equal(result.fingerprint, "");
  assert.equal(result.outcomes.length, 1);
});

test("runVerify fail-fast：第一条红就不跑后面的", async () => {
  const seen: string[][] = [];
  const run: CommandRunner = async (argv) => {
    seen.push(argv);
    return { exitCode: 1, stdout: "✖ 用例A", stderr: "", timedOut: false };
  };
  const result = await runVerify(["node --test a.test.ts", "npx tsc --noEmit"], { cwd: "/repo", run });
  assert.equal(result.ok, false);
  assert.equal(seen.length, 1);
  assert.ok(result.fingerprint.length === 16);
});

test("runVerify 超时算失败", async () => {
  const run: CommandRunner = async (): Promise<CommandRunResult> => ({
    exitCode: null,
    stdout: "",
    stderr: "[verify] 超时",
    timedOut: true,
  });
  const result = await runVerify(["node --test a.test.ts"], { cwd: "/repo", run });
  assert.equal(result.ok, false);
});

test("白名单拒绝时根本不 spawn —— 命令不合法不是 agent 的错", async () => {
  let called = false;
  const run: CommandRunner = async () => {
    called = true;
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  const result = await runVerify(["npm run dev"], { cwd: "/repo", run });
  assert.equal(result.ok, false);
  assert.equal(called, false);
  assert.ok(result.rejected);
  assert.equal(result.rejected?.code, "E_INTERACTIVE");
});

test("done 只有 verify 全绿才签发", () => {
  const plan = markRunning(planOf(), ["a"]);
  const green = applyVerifyOutcome(plan, "a", { ok: true, fingerprint: "", rejected: null });
  assert.equal(green.plan.nodes[0]?.status, "verified");
});

test("判据被白名单拒 -> blocked 且不扣 attempt", () => {
  const plan = markRunning(planOf(), ["a"]);
  const result = applyVerifyOutcome(plan, "a", {
    ok: false,
    fingerprint: "",
    rejected: { command: "npm run dev", code: "E_INTERACTIVE", reason: "会起长驻服务" },
  });
  assert.equal(result.blocked, true);
  assert.equal(result.retryMode, null);
  assert.equal(result.plan.nodes[0]?.status, "blocked");
  assert.equal(result.plan.nodes[0]?.attempt, 1, "契约问题不该消耗 attempt");
});

test("真失败 -> 重派；同一个指纹第二次就 blocked", () => {
  const plan = markRunning(planOf(), ["a"]);
  const first = applyVerifyOutcome(plan, "a", { ok: false, fingerprint: "fp-same", rejected: null });
  assert.equal(first.blocked, false);
  assert.equal(first.retryMode, "continue");
  assert.equal(first.plan.nodes[0]?.attempt, 2);

  const second = applyVerifyOutcome(markRunning(first.plan, ["a"]), "a", {
    ok: false,
    fingerprint: "fp-same",
    rejected: null,
  });
  assert.equal(second.blocked, true);
  assert.equal(second.plan.nodes[0]?.status, "blocked");
});
