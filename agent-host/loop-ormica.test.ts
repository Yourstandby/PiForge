import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyPlan, newNode, saveProjectPlan, totalRetries, type ProjectPlan } from "./project-plan.ts";
import { finishIteration, readIterations, startIteration } from "./loop-iteration.ts";
import { usageOf } from "./loop-runtime.ts";
import { preferenceProfile } from "./loop-preferences.ts";
import { backoffMs, resilientHealingPolicy } from "./loop-healing.ts";
import { autoPlan, decomposeRequirement, splitRequirementItems } from "./loop-planner.ts";
import { checkJsonArtifact, checkNoTestDeletion, checkPathsWithin, runBuiltinRules } from "./loop-verify-rules.ts";
import { checkConstitution, emptyConstitution, loadConstitution } from "./loop-constitution.ts";
import { loopMetrics, writeLoopTrace } from "./loop-trace.ts";
import { baselineFromFiles, checkAppendOnly, checkGuard, checkNewTestSubstance, importedSymbolsFromTest, sha256File } from "./loop-guard.ts";
import { loopTuningFromParams } from "./desktop-loop-extension.ts";
import { decideTick } from "./loop-tick.ts";
import { runLoop, type DispatchContext, type DispatchResult } from "./loop-driver.ts";
import type { CommandRunner } from "./verify-runner.ts";
import { buildWorkerTaskText } from "./worker-task-text.ts";
import {
  ROUTER_MAX_STRENGTH,
  ROUTER_MIN_SAMPLES,
  emptyRouterState,
  loadRouterState,
  reinforce,
  routerPath,
  saveRouterState,
  selectCandidate,
} from "./loop-router.ts";

function planOf(nodes: ProjectPlan["nodes"], patch: Partial<ProjectPlan> = {}): ProjectPlan {
  return { ...emptyPlan({ projectId: "p1", requirement: "r", now: 1 }), nodes, ...patch };
}

function usage(tokens: number, usd = 0): Partial<ProjectPlan> {
  return { usage: { a: { tokens, usd } } };
}

function withTempRepo(run: (cwd: string) => Promise<void> | void): Promise<void> | void {
  const cwd = mkdtempSync(join(tmpdir(), "piforge-ormica-"));
  const finish = () => rmSync(cwd, { recursive: true, force: true });
  try {
    const result = run(cwd);
    if (result instanceof Promise) return result.finally(finish);
    finish();
    return undefined;
  } catch (error) {
    finish();
    throw error;
  }
}

function writeContract(cwd: string, taskId: string, verify: string[]): void {
  const dir = join(cwd, ".pi", "tasks", taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "contract.json"),
    JSON.stringify({ taskId, slices: [{ id: "w1", paths: [`${taskId}.ts`], verify }] }),
    "utf8",
  );
}

const greenRun: CommandRunner = async () => ({ exitCode: 0, stdout: "✔ ok", stderr: "", timedOut: false });

test("reserve：余量不够就提前熔断，不等到上限", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, ...usage(90) });
  const decision = decideTick({ plan, reserveTokens: 20 });
  assert.equal(decision.kind, "budget-exhausted");
  if (decision.kind === "budget-exhausted") assert.equal(decision.reason, "token");
});

test("reserve：余量还够就继续派活", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, ...usage(70) });
  const decision = decideTick({ plan, reserveTokens: 20 });
  assert.equal(decision.kind, "dispatch");
});

test("reserveUsd：美元余量不够也提前熔断", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, usdCap: 10, ...usage(0, 9) });
  const decision = decideTick({ plan, reserveUsd: 2 });
  assert.equal(decision.kind, "budget-exhausted");
  if (decision.kind === "budget-exhausted") assert.equal(decision.reason, "usd");
});

test("timeBudgetMs：耗时到顶熔断", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
  const decision = decideTick({ plan, elapsedMs: 1000, timeBudgetMs: 1000 });
  assert.equal(decision.kind, "budget-exhausted");
  if (decision.kind === "budget-exhausted") assert.equal(decision.reason, "time");
});

test("timeBudgetMs：没到顶不熔断", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
  const decision = decideTick({ plan, elapsedMs: 999, timeBudgetMs: 1000 });
  assert.equal(decision.kind, "dispatch");
});

test("没给 timeBudgetMs 就不按时长砍", () => {
  const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
  assert.equal(decideTick({ plan, elapsedMs: 999_999 }).kind, "dispatch");
});

test("drive：余量不足时第一轮 tick 就停派，dispatch 一次都不调", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, ...usage(85) });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let dispatchCalls = 0;
    const result = await runLoop({
      cwd,
      reserveTokens: 20,
      dispatch: async (): Promise<DispatchResult> => {
        dispatchCalls += 1;
        return { ok: true, tokensUsed: 10 };
      },
      run: greenRun,
    });
    assert.equal(result.outcome, "budget-exhausted");
    assert.equal(dispatchCalls, 0);
  });
});

test("drive：budgetFuse=false 退回老行为，照常派活", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, ...usage(95) });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let dispatchCalls = 0;
    const result = await runLoop({
      cwd,
      reserveTokens: 20,
      budgetFuse: false,
      dispatch: async (): Promise<DispatchResult> => {
        dispatchCalls += 1;
        return { ok: true, tokensUsed: 0 };
      },
      run: greenRun,
    });
    assert.equal(result.outcome, "complete");
    assert.equal(dispatchCalls, 1);
  });
});

test("上下文精简：重派默认只带最近 1 条失败（省 token）", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const seen: number[] = [];
    let fails = 0;
    const redRun: CommandRunner = async () => ({ exitCode: 1, stdout: `✖ 失败 ${++fails}`, stderr: "", timedOut: false });
    const result = await runLoop({
      cwd,
      run: redRun,
      dispatch: async (_node, context: DispatchContext): Promise<DispatchResult> => {
        seen.push(context.failures.length);
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(result.outcome, "stalled");
    assert.ok(seen.length >= 2);
    assert.equal(seen[0], 0);
    assert.equal(Math.max(...seen.slice(1)), 1);
  });
});

test("router：样本 <20 用默认固定值（候选第一个），不拿噪声赌", () => {
  let state = emptyRouterState();
  for (let i = 0; i < ROUTER_MIN_SAMPLES - 1; i += 1) {
    state = reinforce(state, "dispatch:api", "b", { passed: true });
  }
  assert.equal(selectCandidate(state, "dispatch:api", ["a", "b"], () => 0.9), "a");
});

test("router：样本够了按加权采样，高分候选更常被选中", () => {
  let state = emptyRouterState();
  for (let i = 0; i < ROUTER_MIN_SAMPLES; i += 1) {
    state = reinforce(state, "dispatch:api", "good", { passed: true });
    state = reinforce(state, "dispatch:api", "bad", { passed: false });
  }
  const seq = [0.9, 0.5];
  let i = 0;
  const rng = () => seq[i++ % seq.length];
  assert.equal(selectCandidate(state, "dispatch:api", ["bad", "good"], rng), "good");
});

test("router：epsilon 探索会把冷门候选也放出来", () => {
  let state = emptyRouterState();
  for (let i = 0; i < ROUTER_MIN_SAMPLES; i += 1) {
    state = reinforce(state, "dispatch:api", "good", { passed: true });
    state = reinforce(state, "dispatch:api", "bad", { passed: false });
  }
  // 第一次 rng 落进 epsilon(<0.05)，第二次决定取哪个候选（0.99 → 最后一个）
  const seq = [0.01, 0.99];
  let i = 0;
  const rng = () => seq[i++ % seq.length];
  assert.equal(selectCandidate(state, "dispatch:api", ["good", "bad"], rng), "bad");
});

test("router：reward 通过=1 失败=0 扣耗时/花费，分数有上限，且落盘可读回", async () => {
  await withTempRepo((cwd) => {
    let state = emptyRouterState();
    state = reinforce(state, "decompose:api", "by-module", { passed: true, tokens: 10 });
    state = reinforce(state, "decompose:api", "by-module", { passed: true, tokens: 10 });
    state = reinforce(state, "decompose:api", "by-route", { passed: false });
    const samples = state.kinds["decompose:api"];
    assert.equal(samples["by-module"].n, 2);
    assert.ok(samples["by-module"].score > samples["by-route"].score);
    assert.equal(samples["by-route"].score, 0);
    for (let k = 0; k < 50; k += 1) {
      state = reinforce(state, "decompose:api", "by-module", { passed: true });
    }
    assert.ok(samples["by-module"].score <= ROUTER_MAX_STRENGTH);
    assert.ok((state.kinds["decompose:api"]["by-module"].score) <= ROUTER_MAX_STRENGTH);
    saveRouterState(cwd, state);
    const disk = loadRouterState(cwd);
    assert.equal(disk.kinds["decompose:api"]["by-module"].n, 52);
    assert.equal(routerPath(cwd).endsWith(join(".pi", "loop-router.json")), true);
  });
});

test("router 接入：开启后按学到的偏好选 retryMode，并把结果落盘", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    saveRouterState(cwd, {
      version: 1,
      kinds: { "dispatch:a": { continue: { score: 4, n: 25 }, "fresh-session": { score: 0, n: 20 } } },
    });
    const retryModes: Array<string | null> = [];
    let fails = 0;
    const redRun: CommandRunner = async () => ({ exitCode: 1, stdout: `✖ 失败 ${++fails}`, stderr: "", timedOut: false });
    const seq = [0.9, 0.5];
    let i = 0;
    await runLoop({
      cwd,
      run: redRun,
      routerEnabled: true,
      routerRandom: () => seq[i++ % seq.length],
      dispatch: async (_node, context: DispatchContext): Promise<DispatchResult> => {
        retryModes.push(context.retryMode);
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.deepEqual(retryModes, [null, "continue", "continue"]);
    assert.ok(loadRouterState(cwd).kinds["dispatch:a"]["continue"].n > 25);
  });
});

test("router 接入：默认关时行为不变，也不生成 .pi/loop-router.json", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const retryModes: Array<string | null> = [];
    let fails = 0;
    const redRun: CommandRunner = async () => ({ exitCode: 1, stdout: `✖ 失败 ${++fails}`, stderr: "", timedOut: false });
    await runLoop({
      cwd,
      run: redRun,
      dispatch: async (_node, context: DispatchContext): Promise<DispatchResult> => {
        retryModes.push(context.retryMode);
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.deepEqual(retryModes, [null, "continue", "fresh-session"]);
    assert.equal(existsSync(join(cwd, ".pi", "loop-router.json")), false);
  });
});

test("prompt cache：同任务两次派活共享稳定前缀（到硬约束那一段字节一致）", () => {
  const base = {
    brief: "改 lib/render/foo.ts",
    taskId: "a",
    verifyCommands: ["npx tsc --noEmit"],
    skills: ["skill: render"],
    knowledge: ["事实：x 已存在"],
  };
  const first = buildWorkerTaskText({ ...base, attempt: 1, retryMode: null });
  const retry = buildWorkerTaskText({
    ...base,
    attempt: 2,
    retryMode: "continue",
    failures: [{ attempt: 1, fingerprint: "fp-1", outputTail: "✖ 用例A" }],
  });
  let i = 0;
  while (i < first.length && i < retry.length && first[i] === retry[i]) i += 1;
  const guardIndex = first.indexOf("硬约束：");
  assert.ok(guardIndex > 0);
  assert.ok(i > guardIndex, "稳定前缀应至少覆盖 brief+命令+技能+事实+硬约束");
});

test("prompt cache：动态段（轮次/失败/反馈）都在硬约束之后", () => {
  const text = buildWorkerTaskText({
    brief: "b",
    taskId: "a",
    attempt: 2,
    retryMode: "continue",
    failures: [{ attempt: 1, fingerprint: "fp-1", outputTail: "✖ 用例A" }],
    feedback: ["人打回：改接口"],
  });
  const guardAt = text.indexOf("硬约束：");
  assert.ok(guardAt > 0);
  assert.ok(text.indexOf("续跑说明") > guardAt);
  assert.ok(text.indexOf("第 1 次失败") > guardAt);
  assert.ok(text.indexOf("人打回") > guardAt);
});

test("并发派活：同一 tick 两个独立任务并行 dispatch，不再串行等待", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" }), newNode({ taskId: "b" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    writeContract(cwd, "b", ["node --test agent-host/progress-guard.test.ts"]);
    let active = 0;
    let maxActive = 0;
    const result = await runLoop({
      cwd,
      run: greenRun,
      dispatch: async (): Promise<DispatchResult> => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(result.outcome, "complete");
    assert.equal(maxActive, 2);
  });
});

test("verify 仍串行：并行派活时同一时刻只跑一个 verify（同树不互扰）", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" }), newNode({ taskId: "b" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    writeContract(cwd, "b", ["node --test agent-host/progress-guard.test.ts"]);
    let runActive = 0;
    let maxRun = 0;
    const slowRun: CommandRunner = async () => {
      runActive += 1;
      maxRun = Math.max(maxRun, runActive);
      await new Promise((resolve) => setTimeout(resolve, 20));
      runActive -= 1;
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const result = await runLoop({
      cwd,
      run: slowRun,
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.equal(result.outcome, "complete");
    assert.equal(maxRun, 1);
  });
});

test("总重试数：各任务 attempt-1 之和", () => {
  const plan = planOf(
    [
      { ...newNode({ taskId: "a" }), attempt: 3 },
      { ...newNode({ taskId: "b" }), attempt: 1 },
      { ...newNode({ taskId: "c" }), attempt: 0 },
    ],
    { tokenCap: 100 },
  );
  assert.equal(totalRetries(plan), 2);
});

test("iterations.json：finishIteration 记下 retries 与 tokens，可读回", async () => {
  await withTempRepo((cwd) => {
    const started = startIteration(cwd, { requirement: "r", inheritance: "none" });
    assert.equal(started.ok, true);
    finishIteration(cwd, { outcome: "complete", verified: 2, total: 2, retries: 3, tokens: 1234 });
    const ledger = readIterations(cwd);
    assert.equal(ledger.current?.retries, 3);
    assert.equal(ledger.current?.tokens, 1234);
  });
});

test("iterations.json：老记录缺 retries/tokens 时读回默认 0", async () => {
  await withTempRepo((cwd) => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "iterations.json"),
      JSON.stringify({
        version: 1,
        current: {
          id: "iter-old",
          requirement: "旧",
          startedAt: 1,
          finishedAt: 2,
          outcome: "complete",
          verified: 1,
          total: 1,
          inheritance: "partial",
        },
        history: [],
      }),
      "utf8",
    );
    const ledger = readIterations(cwd);
    assert.equal(ledger.current?.retries, 0);
    assert.equal(ledger.current?.tokens, 0);
  });
});

test("decompose 路由：开启时按学到的偏好选拆分策略，并把结果落盘", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([{ ...newNode({ taskId: "a" }), status: "blocked" }], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    for (const id of ["m1", "m2", "r1", "r2"]) {
      writeContract(cwd, id, ["node --test agent-host/progress-guard.test.ts"]);
    }
    saveRouterState(cwd, {
      version: 1,
      kinds: { "decompose:a": { "by-module": { score: 0, n: 20 }, "by-route": { score: 4, n: 25 } } },
    });
    const called: string[] = [];
    const seq = [0.9, 0.5];
    let i = 0;
    const result = await runLoop({
      cwd,
      run: greenRun,
      routerEnabled: true,
      routerRandom: () => seq[i++ % seq.length],
      splitStrategies: [
        { name: "by-module", split: async () => { called.push("by-module"); return [{ taskId: "m1" }, { taskId: "m2" }]; } },
        { name: "by-route", split: async () => { called.push("by-route"); return [{ taskId: "r1" }, { taskId: "r2" }]; } },
      ],
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.deepEqual(called, ["by-route"]);
    assert.equal(result.outcome, "complete");
    assert.ok(loadRouterState(cwd).kinds["decompose:a"]["by-route"].n > 25);
  });
});

test("decompose 路由：默认关时仍走 deps.split，不碰 splitStrategies", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([{ ...newNode({ taskId: "a" }), status: "blocked" }], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    for (const id of ["m1", "m2", "l1", "l2"]) {
      writeContract(cwd, id, ["node --test agent-host/progress-guard.test.ts"]);
    }
    const called: string[] = [];
    const result = await runLoop({
      cwd,
      run: greenRun,
      split: async () => {
        called.push("legacy");
        return [{ taskId: "l1" }, { taskId: "l2" }];
      },
      splitStrategies: [
        { name: "by-module", split: async () => { called.push("strategy"); return [{ taskId: "m1" }, { taskId: "m2" }]; } },
      ],
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.deepEqual(called, ["legacy"]);
    assert.equal(result.outcome, "complete");
    assert.equal(existsSync(join(cwd, ".pi", "loop-router.json")), false);
  });
});

test("usageOf：input+cacheRead+output 记为 tokensUsed，cost 记 usdSpent；没回传返回空", () => {
  const withUsage = { usage: { input: 10, cacheRead: 5, output: 3, cost: 0.25 } } as unknown as Parameters<typeof usageOf>[0];
  assert.deepEqual(usageOf(withUsage), { tokensUsed: 18, usdSpent: 0.25 });
  const none = {} as unknown as Parameters<typeof usageOf>[0];
  assert.deepEqual(usageOf(none), {});
});

test("usageOf：用量全零也不返回 0（否则预算永远不耗）", () => {
  const zero = { usage: { input: 0, cacheRead: 0, output: 0, cost: 0 } } as unknown as Parameters<typeof usageOf>[0];
  assert.deepEqual(usageOf(zero), {});
});

test("loopTuningFromParams：只映射传进来的旋钮（预算/时长/失败条数/路由）", () => {
  assert.deepEqual(loopTuningFromParams({ reserveTokens: 100, routerEnabled: true }), {
    reserveTokens: 100,
    routerEnabled: true,
  });
  assert.deepEqual(loopTuningFromParams({ timeBudgetMs: 5000, failureContextLimit: 2 }), {
    timeBudgetMs: 5000,
    failureContextLimit: 2,
  });
  assert.deepEqual(loopTuningFromParams({}), {});
});

test("偏好档位：四档参数不同，balanced 是默认值", () => {
  const balanced = preferenceProfile("balanced");
  const saver = preferenceProfile("cost_saver");
  const quality = preferenceProfile("quality_first");
  const fastest = preferenceProfile("fastest");
  assert.equal(balanced.maxParallel, 3);
  assert.equal(saver.maxParallel, 1);
  assert.ok(saver.reserveTokens > balanced.reserveTokens);
  assert.equal(quality.failureContextLimit, 3);
  assert.ok(fastest.maxParallel > balanced.maxParallel);
  assert.equal(saver.routerEnabled, true);
});

test("偏好档位：cost_saver 的 reserveTokens 在派活前生效（余量阈值挡住）", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let calls = 0;
    const result = await runLoop({
      cwd,
      preference: "cost_saver",
      run: greenRun,
      dispatch: async (): Promise<DispatchResult> => {
        calls += 1;
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(result.outcome, "budget-exhausted");
    assert.equal(calls, 0);
  });
});

test("偏好档位：fastest 把每 tick 并行度拉到 5（4 个任务全并发）", async () => {
  await withTempRepo(async (cwd) => {
    const ids = ["a", "b", "c", "d"];
    const plan = planOf(ids.map((taskId) => newNode({ taskId })), { tokenCap: 1000 });
    saveProjectPlan(cwd, plan, 1);
    for (const id of ids) writeContract(cwd, id, ["node --test agent-host/progress-guard.test.ts"]);
    let active = 0;
    let maxActive = 0;
    const result = await runLoop({
      cwd,
      preference: "fastest",
      run: greenRun,
      dispatch: async (): Promise<DispatchResult> => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(result.outcome, "complete");
    assert.equal(maxActive, 4);
  });
});

test("自愈退避：backoffMs 指数退避且有上限", () => {
  const policy = { baseDelayMs: 200, factor: 2, maxDelayMs: 5000 };
  assert.equal(backoffMs(1, policy), 200);
  assert.equal(backoffMs(2, policy), 400);
  assert.equal(backoffMs(3, policy), 800);
  assert.equal(backoffMs(10, policy), 5000);
  assert.ok(backoffMs(1, resilientHealingPolicy()) > 0);
});

test("自愈退避：重试前按 attempt 等待（sleep 可注入），首次不等", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const slept: number[] = [];
    let fails = 0;
    const redRun: CommandRunner = async () => ({ exitCode: 1, stdout: `✖ 失败 ${++fails}`, stderr: "", timedOut: false });
    await runLoop({
      cwd,
      run: redRun,
      healingPolicy: { baseDelayMs: 5, factor: 2, maxDelayMs: 1000 },
      sleep: async (ms: number) => {
        slept.push(ms);
      },
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.deepEqual(slept, [5, 10]);
  });
});

test("自动拆解：按条目切成步骤并串依赖，去掉列表前缀", () => {
  const items = splitRequirementItems("1. 写接口\n2. 写测试；3. 跑验证");
  assert.deepEqual(items, ["写接口", "写测试", "跑验证"]);
  const tasks = decomposeRequirement("1. 写接口\n2. 写测试", ["node --test agent-host/progress-guard.test.ts"], ["a.ts"]);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((task) => task.taskId), ["step-1", "step-2"]);
  assert.equal(tasks[0].brief, "写接口");
  assert.equal(tasks[1].dependsOn?.[0], "step-1");
  assert.equal(tasks[0].dependsOn, undefined);
});

test("自动拆解：空需求也至少给一个任务", () => {
  const tasks = decomposeRequirement("   ", ["node --test agent-host/progress-guard.test.ts"], ["a.ts"]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].taskId, "step-1");
});

test("自动拆解：autoPlan 一步落盘 project.json + 每任务契约", async () => {
  await withTempRepo(async (cwd) => {
    const result = await autoPlan(cwd, {
      projectId: "p-auto",
      requirement: "1. 写接口\n2. 写测试",
      verify: ["node --test agent-host/progress-guard.test.ts"],
      paths: ["a.ts"],
    });
    assert.equal(result.ok, true);
    assert.equal(existsSync(join(cwd, ".pi", "project.json")), true);
    assert.equal(existsSync(join(cwd, ".pi", "tasks", "step-1", "contract.json")), true);
    const loaded = JSON.parse(readFileSync(join(cwd, ".pi", "project.json"), "utf8")) as ProjectPlan;
    assert.equal(loaded.nodes.length, 2);
  });
});

test("自动拆解：可插拔 planner 覆盖内置拆分器", async () => {
  await withTempRepo(async (cwd) => {
    const result = await autoPlan(cwd, {
      projectId: "p-auto",
      requirement: "随便什么需求",
      verify: ["node --test agent-host/progress-guard.test.ts"],
      planner: () => [
        { taskId: "api", brief: "写接口", paths: ["a.ts"], verify: ["node --test agent-host/progress-guard.test.ts"] },
      ],
    });
    assert.equal(result.ok, true);
    const loaded = JSON.parse(readFileSync(join(cwd, ".pi", "project.json"), "utf8")) as ProjectPlan;
    assert.deepEqual(loaded.nodes.map((node) => node.taskId), ["api"]);
  });
});

test("内置校验规则：JSON/越界路径/测试文件减少各自能拦住", () => {
  assert.equal(checkJsonArtifact('{"a":1}').ok, true);
  assert.equal(checkJsonArtifact("{bad").ok, false);
  assert.equal(checkPathsWithin(["src/a.ts"], ["src/a.ts", "src/b.ts"]).ok, false);
  assert.equal(checkPathsWithin(["src/"], ["src/a.ts"]).ok, true);
  assert.equal(checkNoTestDeletion(3, 2).ok, false);
  assert.equal(checkNoTestDeletion(3, 3).ok, true);
  const all = runBuiltinRules({
    jsonContent: "{bad",
    declaredPaths: ["src/"],
    changedFiles: ["other/x.ts"],
    testsBefore: 3,
    testsAfter: 1,
  });
  assert.equal(all.ok, false);
  assert.equal(all.problems.length, 3);
});

test("内置校验规则接入：verify 绿但规则不通过 → 按失败重派，不签 verified", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let ruleCalls = 0;
    const result = await runLoop({
      cwd,
      run: greenRun,
      builtinRules: async () => {
        ruleCalls += 1;
        return { ok: false, problems: ["越界改动：x.ts"] };
      },
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.equal(result.outcome, "stalled");
    assert.ok(ruleCalls >= 1);
    assert.equal(result.summary.verified, 0);
  });
});

test("宪法：loadConstitution 默认空规则，.pi/constitution.json 可读；checkConstitution 三条规则", async () => {
  await withTempRepo((cwd) => {
    assert.equal(loadConstitution(cwd).requireVerifyContains.length, 0);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "constitution.json"),
      JSON.stringify({ requireVerifyContains: ["tsc"], forbidCommands: ["rm -rf"], forbidTaskIdPrefixes: ["secret"] }),
      "utf8",
    );
    const loaded = loadConstitution(cwd);
    assert.equal(checkConstitution(loaded, { taskId: "a", commands: ["npx tsc --noEmit"] }).ok, true);
    assert.equal(checkConstitution(loaded, { taskId: "a", commands: ["node --test x"] }).ok, false);
    assert.equal(checkConstitution(loaded, { taskId: "a", commands: ["npx tsc --noEmit && rm -rf x"] }).ok, false);
    assert.equal(checkConstitution(loaded, { taskId: "secret-1", commands: ["npx tsc --noEmit"] }).ok, false);
    assert.equal(checkConstitution(emptyConstitution(), { taskId: "a", commands: [] }).ok, true);
  });
});

test("宪法接入：违反宪法在派活前预检拦下，dispatch 一次不调", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let calls = 0;
    const result = await runLoop({
      cwd,
      run: greenRun,
      constitution: { version: 1, requireVerifyContains: ["tsc"], forbidCommands: [], forbidTaskIdPrefixes: [] },
      dispatch: async (): Promise<DispatchResult> => {
        calls += 1;
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(result.outcome, "stalled");
    assert.equal(calls, 0);
  });
});

test("候选执行者路由：开启时选中候选并传给 dispatch，结果回灌 router", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    saveRouterState(cwd, {
      version: 1,
      kinds: { "dispatch:a": { m1: { score: 0, n: 20 }, m2: { score: 4, n: 25 } } },
    });
    const seen: Array<string | undefined> = [];
    const seq = [0.9, 0.5];
    let i = 0;
    const result = await runLoop({
      cwd,
      run: greenRun,
      routerEnabled: true,
      routerRandom: () => seq[i++ % seq.length],
      dispatchCandidates: () => ["m1", "m2"],
      dispatch: async (_node, context: DispatchContext): Promise<DispatchResult> => {
        seen.push(context.candidate);
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(result.outcome, "complete");
    assert.deepEqual(seen, ["m2"]);
    assert.ok(loadRouterState(cwd).kinds["dispatch:a"]["m2"].n > 25);
  });
});

test("候选执行者路由：默认关时不出现 candidate 字段", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const seen: Array<string | undefined> = [];
    await runLoop({
      cwd,
      run: greenRun,
      dispatchCandidates: () => ["m1", "m2"],
      dispatch: async (_node, context: DispatchContext): Promise<DispatchResult> => {
        seen.push(context.candidate);
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.deepEqual(seen, [undefined]);
  });
});

test("Thought Trail：metrics 从事件流汇总，writeLoopTrace 落 JSONL 可解析", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const result = await runLoop({
      cwd,
      run: greenRun,
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    const metrics = loopMetrics(result.events);
    assert.equal(metrics.dispatches, 1);
    assert.equal(metrics.verifies, 1);
    assert.equal(metrics.verifyFailures, 0);
    assert.ok(metrics.stops >= 1);
    const file = writeLoopTrace(cwd, result.events);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, result.events.length);
    for (const line of lines) assert.equal(typeof (JSON.parse(line) as { type?: string }).type, "string");
  });
});

test("Thought Trail：空事件流 metrics 全 0、JSONL 为空串", () => {
  const metrics = loopMetrics([]);
  assert.deepEqual(metrics, { totalEvents: 0, dispatches: 0, verifies: 0, verifyFailures: 0, splits: 0, stops: 0 });
});

test("宿主闸：target 被改判违规", () => {
  const result = checkGuard({
    target: 999,
    baselineTarget: 92,
    frozen: [],
    expectedHashes: {},
    actualHashes: {},
  });
  assert.equal(result.ok, false);
  assert.match(result.violations[0], /target 被改/);
});

test("宿主闸：frozen 文件哈希不符/缺失判违规，全部一致才放行", () => {
  const bad = checkGuard({
    target: 1,
    baselineTarget: 1,
    frozen: ["a.ts"],
    expectedHashes: { "a.ts": "aaa" },
    actualHashes: { "a.ts": "bbb" },
  });
  assert.equal(bad.ok, false);
  assert.match(bad.violations[0], /frozen 文件被改/);
  const missing = checkGuard({
    target: 1,
    baselineTarget: 1,
    frozen: ["a.ts", "b.ts"],
    expectedHashes: { "a.ts": "aaa" },
    actualHashes: { "a.ts": "aaa", "b.ts": "bbb" },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.violations.join(""), /没给基线哈希/);
  const ok = checkGuard({ target: 1, baselineTarget: 1, frozen: ["a.ts"], expectedHashes: { "a.ts": "aaa" }, actualHashes: { "a.ts": "aaa" } });
  assert.equal(ok.ok, true);
});

test("宿主闸：baselineFromFiles 对真实文件算稳定哈希，缺文件跳过", async () => {
  await withTempRepo((cwd) => {
    writeFileSync(join(cwd, "x.txt"), "hello", "utf8");
    const a = baselineFromFiles(cwd, ["x.txt", "nope.txt"]);
    assert.equal(typeof a["x.txt"], "string");
    assert.equal(a["nope.txt"], undefined);
    assert.equal(sha256File(join(cwd, "x.txt")), a["x.txt"]);
  });
});

test("宿主闸：测试文件只许追加，改/删已有行判违规", () => {
  const before = "test(\"a\", () => {\n  assert.equal(1, 1);\n});\n";
  const appended = before + "test(\"b\", () => {});\n";
  assert.equal(checkAppendOnly(before, appended).ok, true);
  const weakened = "test(\"a\", () => {\n  assert.ok(true);\n});\n";
  const result = checkAppendOnly(before, weakened);
  assert.equal(result.ok, false);
  assert.match(result.violations.join(""), /已有测试行被改/);
});

test("上下文精简：failureContextLimit 可配（2 就带 2 条）", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const seen: number[] = [];
    let fails = 0;
    const redRun = async (): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> => ({
      exitCode: 1,
      stdout: `✖ 失败 ${++fails}`,
      stderr: "",
      timedOut: false,
    });
    await runLoop({
      cwd,
      run: redRun,
      failureContextLimit: 2,
      dispatch: async (_node, context: DispatchContext): Promise<DispatchResult> => {
        seen.push(context.failures.length);
        return { ok: true, tokensUsed: 0 };
      },
    });
    assert.equal(Math.max(...seen), 2);
  });
});

test("drive：时长到顶落 budget-exhausted", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let clock = 0;
    let dispatchCalls = 0;
    const result = await runLoop({
      cwd,
      timeBudgetMs: 500,
      now: () => (clock += 500),
      dispatch: async (): Promise<DispatchResult> => {
        dispatchCalls += 1;
        return { ok: true, tokensUsed: 0 };
      },
      run: greenRun,
    });
    assert.equal(result.outcome, "budget-exhausted");
    assert.equal(dispatchCalls, 0);
  });
});

test("宿主闸：新增恒真/无断言测试判违规，有效新测试放行", () => {
  const before = 'test("old", () => { assert.equal(checkGuard, checkGuard); });\n';
  const trivial = before + 'test("fake", () => { assert.ok(true); });\n';
  assert.equal(checkNewTestSubstance(before, trivial, ["checkGuard"]).ok, false);
  const noAssert = before + 'test("fake2", () => { const x = 1; });\n';
  assert.equal(checkNewTestSubstance(before, noAssert, ["checkGuard"]).ok, false);
  const valid = before + 'test("real", () => { assert.equal(typeof checkGuard, "function"); });\n';
  assert.equal(checkNewTestSubstance(before, valid, ["checkGuard"]).ok, true);
});

test("宿主闸：importedSymbolsFromTest 只提炼被测模块符号", () => {
  const source = 'import { a, b as c, type T } from "./loop-guard.ts";\nimport { x } from "./loop-guard.test.ts";\nimport test from "node:test";\n';
  assert.deepEqual(importedSymbolsFromTest(source).sort(), ["T", "a", "b"]);
});

import { resolveTurnBudget } from "./desktop-tool-guard-extension.ts";

test("工具调用预算可配：env 覆写 soft/hard，hard=0 关掉提醒", () => {
  assert.deepEqual(resolveTurnBudget({}), { softLimit: 12, hardLimit: 24 });
  assert.deepEqual(resolveTurnBudget({ PIFORGE_TURN_BUDGET_SOFT: "20", PIFORGE_TURN_BUDGET_HARD: "60" }), { softLimit: 20, hardLimit: 60 });
  assert.equal(resolveTurnBudget({ PIFORGE_TURN_BUDGET_HARD: "0" }).hardLimit, 0);
  assert.deepEqual(resolveTurnBudget({ PIFORGE_TURN_BUDGET_SOFT: "bad" }), { softLimit: 12, hardLimit: 24 });
});

test("复杂档宿主注入：loopTuningFromParams 传 tier=complex 强制 tokenCap+quality_first，默认档不注入", () => {
  const complex = loopTuningFromParams({ tier: "complex" });
  assert.equal(complex.preference, "quality_first");
  assert.equal(complex.tokenCap, 5_000_000);
  assert.deepEqual(loopTuningFromParams({ tier: "default" }), {});
  assert.deepEqual(loopTuningFromParams({}), {});
});

test("复杂档宿主注入：deps.tokenCap 覆盖计划 tokenCap，预算不再提前熔断", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100, usage: { a: { tokens: 85, usd: 0 } } });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const blocked = await runLoop({
      cwd,
      run: greenRun,
      reserveTokens: 20,
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.equal(blocked.outcome, "budget-exhausted");
    const lifted = await runLoop({
      cwd,
      run: greenRun,
      reserveTokens: 20,
      tokenCap: 1_000_000,
      preference: "quality_first",
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.equal(lifted.outcome, "complete");
  });
});

import { effectiveLoopTier, getLoopTierFor, setLoopTierFor, suggestLoopTier } from "../lib/loop-tier.ts";

test("档位按会话存：会话键互不影响并回落全局", () => {
  const data: Record<string, string> = {};
  const storage = {
    getItem: (k: string): string | null => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = v; },
  };
  setLoopTierFor("complex", "s1", storage);
  assert.equal(getLoopTierFor("s1", storage), "complex");
  assert.equal(getLoopTierFor("s2", storage), "default");
  assert.equal(getLoopTierFor(null, storage), "default");
});

test("自动判档：条目多/关键词自动升级复杂档", () => {
  assert.equal(suggestLoopTier("修一个拼写"), "default");
  assert.equal(suggestLoopTier("1. a\n2. b\n3. c\n4. d"), "complex");
  assert.equal(suggestLoopTier("跨模块重构整个鉴权"), "complex");
  assert.equal(effectiveLoopTier("修个 typo", "default"), "default");
  assert.equal(effectiveLoopTier("修个 typo", "complex"), "complex");
  assert.equal(effectiveLoopTier("迁移到新协议", "default"), "complex");
});

import { loopTierLimitText, loopTierLimits } from "../lib/loop-tier.ts";

test("档位限额可见：默认档显示 12/24 与 500k，复杂档显示不限与 5M", () => {
  assert.deepEqual(loopTierLimits("default"), { soft: 12, hard: 24, tokenCap: 500_000 });
  assert.deepEqual(loopTierLimits("complex"), { soft: 0, hard: 0, tokenCap: 5_000_000 });
  assert.match(loopTierLimitText("default"), /12\/24/);
  assert.match(loopTierLimitText("complex"), /5000000/);
});

test("cost_saver 余量更温和：5k 不会把小项目直接熔断", () => {
  assert.equal(preferenceProfile("cost_saver").reserveTokens, 5000);
});

test("Thought Trail 自动落盘：runLoop 每事件写一行 JSON 到 supervision/loop-trace.jsonl", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf([newNode({ taskId: "a" })], { tokenCap: 100 });
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const result = await runLoop({
      cwd,
      run: greenRun,
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    const file = join(cwd, ".pi", "supervision", "loop-trace.jsonl");
    assert.equal(existsSync(file), true);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, result.events.length);
    const parsed = lines.map((line) => JSON.parse(line) as { type?: string });
    assert.ok(parsed.some((event) => event.type === "dispatch"));
    assert.ok(parsed.some((event) => event.type === "stop"));
  });
});

test("宿主闸加强：只有 assert.ok(变量) 的真值断言判无价值新测试", () => {
  const before = 'test("old", () => { assert.equal(checkGuard, checkGuard); });\n';
  const weak = before + 'test("weak", () => { const r = checkGuard({}); assert.ok(r); });\n';
  assert.equal(checkNewTestSubstance(before, weak, ["checkGuard"]).ok, false);
  const strong = before + 'test("strong", () => { assert.equal(typeof checkGuard, "function"); });\n';
  assert.equal(checkNewTestSubstance(before, strong, ["checkGuard"]).ok, true);
});

test("durable 恢复：上次驱动死在半路留下 running 节点，冷启动记崩溃并重派完成", async () => {
  await withTempRepo(async (cwd) => {
    const plan = planOf(
      [{ ...newNode({ taskId: "a" }), status: "running", attempt: 1 }],
      { tokenCap: 100 },
    );
    saveProjectPlan(cwd, plan, 1);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const result = await runLoop({
      cwd,
      run: greenRun,
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    assert.equal(result.outcome, "complete");
    assert.ok(result.events.some((event) => event.type === "recovered"));
    assert.equal(result.plan?.nodes[0].crashes, 1);
    assert.equal(result.plan?.nodes[0].status, "verified");
  });
});

test("goto 并发：两个任务同 tick 触发 goto 都生效，不互相覆盖", async () => {
  await withTempRepo(async (cwd) => {
    const base = planOf(
      [
        { ...newNode({ taskId: "root" }), status: "verified" },
        { ...newNode({ taskId: "a", dependsOn: ["root"] }), status: "pending" },
        { ...newNode({ taskId: "b", dependsOn: ["root"] }), status: "pending" },
      ],
      { tokenCap: 1000 },
    );
    saveProjectPlan(cwd, base, 1);
    for (const id of ["a", "b"]) {
      const dir = join(cwd, ".pi", "tasks", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "contract.json"),
        JSON.stringify({
          taskId: id,
          onFailure: { goto: "root", maxDepth: 1 },
          slices: [{ id: "w1", paths: [id + ".ts"], verify: ["node --test agent-host/progress-guard.test.ts"] }],
        }),
        "utf8",
      );
    }
    writeContract(cwd, "root", ["node --test agent-host/progress-guard.test.ts"]);
    let fails = 0;
    const redRun: CommandRunner = async () => ({ exitCode: 1, stdout: `✖ 失败 ${++fails}`, stderr: "", timedOut: false });
    const result = await runLoop({
      cwd,
      run: redRun,
      maxTicks: 4,
      dispatch: async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 0 }),
    });
    const gotos = result.events.filter((event) => event.type === "goto");
    const gotoIds = new Set(gotos.map((event) => (event as { taskId?: string }).taskId));
    assert.deepEqual([...gotoIds].sort(), ["a", "b"]);
  });
});
