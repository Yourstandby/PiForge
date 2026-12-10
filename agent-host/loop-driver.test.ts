import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyPlan,
  loadProjectPlan,
  markRunning,
  newNode,
  projectPlanPath,
  saveProjectPlan,
  type ProjectPlan,
} from "./project-plan.ts";
import { loadTaskVerifyCommands, runLoop, type DispatchResult } from "./loop-driver.ts";
import type { CommandRunner } from "./verify-runner.ts";

function withTempRepo(run: (cwd: string) => Promise<void> | void): Promise<void> | void {
  const cwd = mkdtempSync(join(tmpdir(), "piforge-driver-"));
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

function planWith(cwd: string, taskIds: string[], patch: Partial<ProjectPlan> = {}): ProjectPlan {
  const plan = { ...emptyPlan({ projectId: "p1", requirement: "r", taskIds, now: 1 }), ...patch };
  return saveProjectPlan(cwd, plan, 1);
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
const okDispatch = async (): Promise<DispatchResult> => ({ ok: true, tokensUsed: 10 });

test("全流程：派活 -> verify 绿 -> 签发 done -> complete，且结果落盘", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a", "b"]);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    writeContract(cwd, "b", ["node --test agent-host/progress-guard.test.ts"]);

    const result = await runLoop({ cwd, dispatch: okDispatch, run: greenRun });
    assert.equal(result.outcome, "complete");
    assert.ok(result.plan);
    assert.equal(result.plan?.nodes.every((node) => node.status === "verified"), true);

    const disk = loadProjectPlan(cwd);
    assert.ok(disk?.ok);
    if (!disk?.ok) return;
    assert.equal(disk.plan.nodes.every((node) => node.status === "verified"), true);
    assert.equal(disk.plan.usage["a"]?.tokens, 10);
    /* supervision/ 是 loop 每 tick 打的监督心跳（turnend-guard 判「监督是否还活着」用）。 */
    assert.deepEqual(readdirSync(join(cwd, ".pi")), ["knowledge.jsonl", "project.json", "supervision", "tasks"]);
  });
});

test("状态先落盘再干活：dispatch 时磁盘上已经是 running", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    const seen: string[] = [];

    await runLoop({
      cwd,
      dispatch: async () => {
        const disk = loadProjectPlan(cwd);
        seen.push(disk?.ok ? (disk.plan.nodes[0]?.status ?? "?") : "invalid");
        return { ok: true, tokensUsed: 1 };
      },
      run: greenRun,
    });

    assert.deepEqual(seen, ["running"]);
  });
});

test("verify 红就重派：第二次绿了才 complete", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    let calls = 0;
    const run: CommandRunner = async () => {
      calls += 1;
      return calls === 1
        ? { exitCode: 1, stdout: "✖ 用例A (1.00ms)", stderr: "", timedOut: false }
        : { exitCode: 0, stdout: "✔ ok", stderr: "", timedOut: false };
    };

    const result = await runLoop({ cwd, dispatch: okDispatch, run });
    assert.equal(result.outcome, "complete");
    assert.equal(result.plan?.nodes[0]?.attempt, 2);
  });
});

test("没有契约 = 没有判据：blocked 且不扣 attempt，loop 因此停在 stalled", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    const result = await runLoop({ cwd, dispatch: okDispatch, run: greenRun });
    // 不许把"没判据"当成"完成"悄悄跳过 —— 那正是 97% 完成的假项目。
    assert.equal(result.outcome, "stalled");
    assert.equal(result.plan?.nodes[0]?.status, "blocked");
    // attempt 停在 0：这活压根没跑过。派活前就被拦下，不浪费一个 worker。
    assert.equal(result.plan?.nodes[0]?.attempt, 0, "契约问题不该消耗 attempt");
    assert.ok((result.plan?.nodes[0]?.blockedReason ?? "").includes("E_CONTRACT_MISSING"));
    assert.ok(result.detail.includes("a"));
    assert.ok(result.events.some((event) => event.type === "no-verify-commands"));
  });
});

test("worker 失败走 recordFailure 并重派", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    let calls = 0;
    const dispatch = async (): Promise<DispatchResult> => {
      calls += 1;
      return calls === 1 ? { ok: false, error: "worker 崩了输出" } : { ok: true, tokensUsed: 5 };
    };
    const result = await runLoop({ cwd, dispatch, run: greenRun });
    assert.equal(result.outcome, "complete");
    assert.equal(result.plan?.nodes[0]?.attempt, 2);
  });
});

test("宿主崩溃不扣 attempt，但有独立上限", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    const result = await runLoop({
      cwd,
      dispatch: async () => ({ ok: false, crashed: true, error: "spawn ENOENT" }),
      run: greenRun,
      maxTicks: 10,
    });
    assert.equal(result.plan?.nodes[0]?.status, "blocked");
    assert.equal(result.plan?.nodes[0]?.attempt, 1, "崩溃不消耗 attempt");
    // 1 次派活的 attempt=1，再加两次崩溃到上限
    assert.equal(result.plan?.nodes[0]?.crashes, 3);
  });
});

test("崩溃恢复：磁盘上留着 running 说明上个驱动死在半路", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    const withRunning = markRunning({ ...emptyPlan({ projectId: "p1", requirement: "r" }), nodes: [newNode({ taskId: "a" })] }, ["a"]);
    saveProjectPlan(cwd, withRunning, 2);

    const result = await runLoop({ cwd, dispatch: okDispatch, run: greenRun });
    assert.ok(result.events.some((event) => event.type === "recovered"));
    assert.equal(result.outcome, "complete");
    const recovered = result.events.find((event) => event.type === "recovered");
    assert.equal(recovered?.type === "recovered" ? recovered.taskId : "", "a");
  });
});

test("预算耗尽：落盘后返回，不继续烧", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"], { tokenCap: 100 });
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    let calls = 0;
    // 每次失败输出都不同，绕开「相同指纹」那条刹车，逼出 token 硬顶
    const run: CommandRunner = async () => {
      calls += 1;
      return { exitCode: 1, stdout: `✖ 用例 ${calls}`, stderr: "", timedOut: false };
    };
    const result = await runLoop({
      cwd,
      dispatch: async () => ({ ok: true, tokensUsed: 60 }),
      run,
    });
    assert.equal(result.outcome, "budget-exhausted");
    assert.ok((result.plan?.usage["a"]?.tokens ?? 0) >= 100);
    assert.ok(result.detail.includes("预算耗尽"));
    assert.ok(existsSync(projectPlanPath(cwd)));
    // 预算先于 attempt 用尽触发（两次尝试 120 tokens > 100）
    assert.equal(result.plan?.nodes[0]?.status, "pending");
  });
});

test("一直同一个错 -> blocked -> 自动拆一次 -> 子任务过了就继续", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    const verifyCommands = async (taskId: string) => ({
      ok: true as const,
      commands: [`node --test ${taskId}.test.ts`],
    });
    const run: CommandRunner = async (argv) => {
      const target = argv[2] ?? "";
      return /^a\.test\.ts$/.test(target)
        ? { exitCode: 1, stdout: `✖ 用例 ${target}`, stderr: "", timedOut: false }
        : { exitCode: 0, stdout: "✔ ok", stderr: "", timedOut: false };
    };

    const result = await runLoop({
      cwd,
      dispatch: okDispatch,
      verifyCommands,
      run,
      split: async ({ node }) =>
        node.taskId === "a" ? [{ taskId: "a1" }, { taskId: "a2" }] : null,
    });

    assert.equal(result.outcome, "complete");
    assert.ok(result.events.some((event) => event.type === "split"));
    const byId = new Map((result.plan?.nodes ?? []).map((node) => [node.taskId, node]));
    assert.deepEqual(byId.get("a")?.splitInto, ["a1", "a2"]);
    assert.equal(byId.get("a1")?.status, "verified");
    assert.equal(byId.get("a2")?.status, "verified");
  });
});

test("判据不可自动执行：派活前就拦住，一个 worker 都不白烧", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["npm run dev"]); // E_INTERACTIVE
    let dispatched = 0;
    const result = await runLoop({
      cwd,
      dispatch: async () => {
        dispatched += 1;
        return { ok: true, tokensUsed: 999 };
      },
      run: greenRun,
    });
    assert.equal(dispatched, 0, "命令本身不合法，跑 worker 是纯浪费");
    assert.equal(result.outcome, "stalled");
    assert.equal(result.plan?.nodes[0]?.status, "blocked");
    assert.equal(result.plan?.nodes[0]?.attempt, 0, "从没跑过，attempt 停在 0");
    assert.ok((result.plan?.nodes[0]?.blockedReason ?? "").includes("E_INTERACTIVE"));
    assert.ok(result.events.some((event) => event.type === "preflight-failed"));
    assert.equal(result.plan?.usage["a"], undefined, "没派活就不该有消耗记录");
  });
});

test("拆不动就停在 stalled，并说清是谁", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    const verifyCommands = async () => ({ ok: true as const, commands: ["node --test a.test.ts"] });
    const run: CommandRunner = async () => ({
      exitCode: 1,
      stdout: "✖ 用例A",
      stderr: "",
      timedOut: false,
    });
    const result = await runLoop({ cwd, dispatch: okDispatch, verifyCommands, run, split: async () => null });
    assert.equal(result.outcome, "stalled");
    assert.ok(result.detail.includes("a"));
    assert.ok(result.detail.includes("拆不动"));
  });
});

test("合流后整体验收红了：切片全绿也不算完成", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"], { integrationVerify: ["npm run verify -- --full"] });
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    let barrierRuns = 0;
    const result = await runLoop({
      cwd,
      dispatch: okDispatch,
      run: greenRun,
      integrationVerify: async () => {
        barrierRuns += 1;
        return {
          ok: false,
          outcomes: [
            {
              command: "npm run verify -- --full",
              argv: ["npm", "run", "verify", "--", "--full"],
              exitCode: 1,
              stdout: "✖ tsc: 两片合起来类型冲突",
              stderr: "",
              timedOut: false,
            },
          ],
          fingerprint: "abc123",
          rejected: null,
        };
      },
    });
    assert.equal(barrierRuns, 1, "每轮合流后跑一次，不是每个切片跑一次");
    assert.equal(result.outcome, "integration-verify-failed");
    assert.equal(result.plan?.nodes[0]?.status, "verified", "切片本身仍然是绿的");
    assert.match(result.detail, /合流后整体验收失败/);
    assert.match(result.detail, /abc123/);
  });
});

test("合流后整体验收通过才算 complete", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"], { integrationVerify: ["npm run verify -- --full"] });
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    const result = await runLoop({
      cwd,
      dispatch: okDispatch,
      run: greenRun,
      integrationVerify: async () => ({ ok: true, outcomes: [], fingerprint: "", rejected: null }),
    });
    assert.equal(result.outcome, "complete");
  });
});

test("声明了 integrationVerify 却没接线：不算完成，也不许静默通过", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"], { integrationVerify: ["npm run verify -- --full"] });
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    const result = await runLoop({ cwd, dispatch: okDispatch, run: greenRun });
    assert.equal(result.outcome, "integration-verify-failed");
    assert.match(result.detail, /没有接线/);
  });
});

test("integrationVerify 命令不合规同样挡住：这是唯一允许 --full 的地方", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"], { integrationVerify: ["npm run dev"] });
    writeContract(cwd, "a", ["node --test x.test.ts"]);
    let called = false;
    const result = await runLoop({
      cwd,
      dispatch: okDispatch,
      run: greenRun,
      integrationVerify: async () => {
        called = true;
        return { ok: true, outcomes: [], fingerprint: "", rejected: null };
      },
    });
    assert.equal(called, false, "不合规的命令根本不该被执行");
    assert.equal(result.outcome, "integration-verify-failed");
    assert.match(result.detail, /E_INTERACTIVE/);
  });
});

test("没有计划就明说没有，不伪造空计划", async () => {
  await withTempRepo(async (cwd) => {
    const result = await runLoop({ cwd, dispatch: okDispatch, run: greenRun });
    assert.equal(result.outcome, "no-plan");
    assert.equal(result.plan, null);
    assert.ok(result.detail.includes("project.json"));
  });
});

test("计划坏掉就拒绝启动，不猜着修", async () => {
  await withTempRepo(async (cwd) => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(projectPlanPath(cwd), '{"version":1,"nodes":', "utf8");
    const result = await runLoop({ cwd, dispatch: okDispatch, run: greenRun });
    assert.equal(result.outcome, "plan-invalid");
    assert.equal(result.plan, null);
    assert.ok(result.detail.includes("E_PLAN_JSON"));
  });
});

test("契约读取：取所有切片 verify 的并集，缺一片都不算完成", () => {
  withTempRepo((cwd) => {
    const dir = join(cwd, ".pi", "tasks", "t1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "contract.json"),
      JSON.stringify({
        taskId: "t1",
        slices: [
          { id: "w1", paths: ["a.ts"], verify: ["npx tsc --noEmit"] },
          { id: "w2", paths: ["b.ts"], verify: ["node --test b.test.ts"] },
        ],
      }),
      "utf8",
    );
    const result = loadTaskVerifyCommands(cwd, "t1");
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok ? result.commands : [], ["npx tsc --noEmit", "node --test b.test.ts"]);

    const missing = loadTaskVerifyCommands(cwd, "nope");
    assert.equal(missing.ok, false);
    assert.equal(missing.ok ? "" : missing.code, "E_CONTRACT_MISSING");
  });
});

test("契约里有切片没写 verify -> 整体不认", () => {
  withTempRepo((cwd) => {
    const dir = join(cwd, ".pi", "tasks", "t2");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "contract.json"),
      JSON.stringify({ taskId: "t2", slices: [{ id: "w1", paths: ["a.ts"], verify: ["npx tsc --noEmit"] }, { id: "w2", paths: ["b.ts"] }] }),
      "utf8",
    );
    const result = loadTaskVerifyCommands(cwd, "t2");
    assert.equal(result.ok, false);
    assert.equal(result.ok ? "" : result.code, "E_VERIFY_EMPTY");
    // 别顺手把它读成"只有 w1 要验"——那等于放行一片没判据的活
    assert.ok(readFileSync(join(dir, "contract.json"), "utf8").length > 0);
  });
});

test("缺能力时不判死：缺口补上后重新武装并重派", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const capabilitiesSeen: unknown[] = [];
    let calls = 0;
    const dispatch = async (_node: unknown, context: { capabilities?: unknown }): Promise<DispatchResult> => {
      capabilitiesSeen.push(context.capabilities);
      calls += 1;
      if (calls === 1) return { ok: false, error: "PERMISSION_MISSING — tool=bash is not granted" };
      return { ok: true, tokensUsed: 5 };
    };

    const result = await runLoop({ cwd, dispatch: dispatch as never, run: greenRun });
    assert.equal(result.outcome, "complete");
    assert.equal(calls, 2, "补能力后必须重派一次");
    assert.ok(
      result.events.some((event) => event.type === "capability-gap" && event.autoRepair === true),
      "缺口必须出现在事件流里",
    );
    const last = capabilitiesSeen[1] as { tools?: string[] } | undefined;
    assert.ok(last?.tools?.includes("bash"), "第二次派活必须带上补出来的 bash");
  });
});

test("缺二进制这类缺口不自动重试，交给人", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    let calls = 0;
    const dispatch = async (): Promise<DispatchResult> => {
      calls += 1;
      return { ok: false, error: "frobnicator: command not found" };
    };
    const result = await runLoop({ cwd, dispatch, run: greenRun });
    assert.notEqual(result.outcome, "complete");
    assert.ok(
      result.events.some((event) => event.type === "capability-gap" && event.autoRepair === false),
      "补不了的缺口必须写进事件流",
    );
    assert.ok(calls >= 1);
  });
});

test("verify 跑在 worker 自己的工作树里，不是主仓（假绿防线）", async () => {
  await withTempRepo(async (cwd) => {
    const tree = join(cwd, "worker-tree");
    mkdirSync(tree, { recursive: true });
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const seen: string[] = [];
    const dispatch = async (): Promise<DispatchResult> => ({ ok: true, cwd: tree });
    const run: CommandRunner = async (_argv, runCwd) => {
      seen.push(runCwd);
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const result = await runLoop({ cwd, dispatch, run });
    assert.equal(result.outcome, "complete");
    assert.deepEqual(seen, [tree], "verify 必须在 worker 的树里跑：主仓干净会让「没改动」验成绿");
  });
});

test("worker 树没了：按失败计，绝不回落主仓把「没改动」验成绿", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const seen: string[] = [];
    const dispatch = async (): Promise<DispatchResult> => ({ ok: true, cwd: join(cwd, "gone-tree") });
    const run: CommandRunner = async (_argv, runCwd) => {
      seen.push(runCwd);
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const result = await runLoop({ cwd, dispatch, run });
    assert.deepEqual(seen, [], "树不存在时一条 verify 都不该跑");
    assert.ok(
      result.events.some((event) => event.type === "dispatch-failed" && /E_VERIFY_CWD_GONE/.test(event.reason)),
      "必须明说工作树没了，而不是悄悄换成主仓",
    );
  });
});

test("dispatch 不报 cwd 时退回同树：老计划行为不变", async () => {
  await withTempRepo(async (cwd) => {
    planWith(cwd, ["a"]);
    writeContract(cwd, "a", ["node --test agent-host/progress-guard.test.ts"]);
    const seen: string[] = [];
    const dispatch = async (): Promise<DispatchResult> => ({ ok: true });
    const run: CommandRunner = async (_argv, runCwd) => {
      seen.push(runCwd);
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const result = await runLoop({ cwd, dispatch, run });
    assert.equal(result.outcome, "complete");
    assert.deepEqual(seen, [cwd], "没报树就用 deps.cwd（向后兼容）");
  });
});
