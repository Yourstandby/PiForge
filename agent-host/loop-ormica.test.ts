import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyPlan, newNode, saveProjectPlan, type ProjectPlan } from "./project-plan.ts";
import { decideTick } from "./loop-tick.ts";
import { runLoop, type DispatchContext, type DispatchResult } from "./loop-driver.ts";
import type { CommandRunner } from "./verify-runner.ts";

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
