import test from "node:test";
import assert from "node:assert/strict";
import { newNode, type PlanNode } from "./project-plan.ts";
import type { DispatchContext, TaskContractSummary } from "./loop-driver.ts";
import { createLoopDispatch, type LoopDispatchDeps } from "./loop-dispatch.ts";

const CONTRACT: TaskContractSummary = {
  ok: true,
  brief: "[w1] 改 lib/render/foo.ts 的渲染逻辑",
  commands: ["npx tsc --noEmit"],
  sliceCount: 1,
};

function nodeOf(patch: Partial<PlanNode> = {}): PlanNode {
  return { ...newNode({ taskId: "a" }), ...patch };
}

function contextOf(patch: Partial<DispatchContext> = {}): DispatchContext {
  return { retryMode: null, failures: [], ...patch };
}

function depsOf(patch: Partial<LoopDispatchDeps> = {}): LoopDispatchDeps {
  return {
    cwd: "/repo",
    parentSessionId: "s1",
    loadContract: async () => CONTRACT,
    spawn: async () => ({ workerId: "w-1" }),
    wait: async () => ({ ok: true, tokensUsed: 42 }),
    ...patch,
  };
}

test("契约不可用就不 spawn —— 没有 brief 也没有判据，起了也只能瞎猜", async () => {
  let spawned = 0;
  const dispatch = createLoopDispatch(
    depsOf({
      loadContract: async () => ({ ok: false, code: "E_CONTRACT_MISSING", reason: "没有契约" }),
      spawn: async () => {
        spawned += 1;
        return { workerId: "w-1" };
      },
    }),
  );
  const result = await dispatch(nodeOf(), contextOf());
  assert.equal(spawned, 0);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /E_CONTRACT_MISSING/);
});

test("首次派活：attempt 从 1 起，任务文本走首次分支", async () => {
  const seen: Array<{ task: string; attempt: number }> = [];
  const dispatch = createLoopDispatch(
    depsOf({
      spawn: async (input) => {
        seen.push({ task: input.task, attempt: input.attempt });
        return { workerId: "w-1" };
      },
    }),
  );
  const result = await dispatch(nodeOf({ attempt: 0 }), contextOf());
  assert.equal(result.ok, true);
  assert.equal(seen[0]?.attempt, 1, "节点 attempt=0 时这次跑的是第 1 次");
  assert.match(seen[0]?.task ?? "", /不许修改这些命令/);
  assert.doesNotMatch(seen[0]?.task ?? "", /接管说明/);
  assert.equal(result.tokensUsed, 42, "用量要透传给 driver 记账");
});

test("续跑：把上一次的失败原文塞进任务文本", async () => {
  let task = "";
  const dispatch = createLoopDispatch(
    depsOf({
      spawn: async (input) => {
        task = input.task;
        return { workerId: "w-1" };
      },
    }),
  );
  await dispatch(
    nodeOf({ attempt: 2 }),
    contextOf({
      retryMode: "continue",
      failures: [{ attempt: 1, fingerprint: "fp-1", outputTail: "AssertionError: expected 1 got 2" }],
    }),
  );
  assert.match(task, /第 2 轮/);
  assert.match(task, /expected 1 got 2/);
});

test("换脑：先把旧进度打成 wip 分支，再派活", async () => {
  const order: string[] = [];
  let task = "";
  const dispatch = createLoopDispatch(
    depsOf({
      preserveWip: async ({ taskId, attempt }) => {
        order.push(`wip:${taskId}/${attempt}`);
        return `wip/${taskId}/attempt-${attempt}`;
      },
      spawn: async (input) => {
        order.push("spawn");
        task = input.task;
        return { workerId: "w-1" };
      },
    }),
  );
  const result = await dispatch(
    nodeOf({ attempt: 3 }),
    contextOf({
      retryMode: "fresh-session",
      failures: [{ attempt: 2, fingerprint: "fp-2", outputTail: "✖ 用例A" }],
    }),
  );
  assert.deepEqual(order, ["wip:a/3", "spawn"]);
  assert.match(task, /接管说明/);
  assert.match(task, /wip\/a\/attempt-3/);
  assert.equal(result.ok, true);
});

test("取证分支打不出来不该挡住重派", async () => {
  let spawned = 0;
  const dispatch = createLoopDispatch(
    depsOf({
      preserveWip: async () => {
        throw new Error("git 挂了");
      },
      spawn: async () => {
        spawned += 1;
        return { workerId: "w-1" };
      },
    }),
  );
  const result = await dispatch(nodeOf({ attempt: 3 }), contextOf({ retryMode: "fresh-session" }));
  assert.equal(spawned, 1);
  assert.equal(result.ok, true);
});

test("worker 崩溃原样透传：crashed 由 driver 决定怎么记", async () => {
  const dispatch = createLoopDispatch(depsOf({ wait: async () => ({ ok: false, crashed: true, error: "spawn ENOENT" }) }));
  const result = await dispatch(nodeOf(), contextOf());
  assert.equal(result.ok, false);
  assert.equal(result.crashed, true);
  assert.match(result.error ?? "", /ENOENT/);
});

test("worker 报告失败：不是崩溃，走普通重派", async () => {
  const dispatch = createLoopDispatch(depsOf({ wait: async () => ({ ok: false, error: "worker 说改不动" }) }));
  const result = await dispatch(nodeOf(), contextOf());
  assert.equal(result.ok, false);
  assert.notEqual(result.crashed, true);
  assert.match(result.error ?? "", /改不动/);
});

test("合流失败算这次派活失败：不能把没合进来的活当完成", async () => {
  const dispatch = createLoopDispatch(
    depsOf({ merge: async () => ({ ok: false, reason: "冲突且已中止" }) }),
  );
  const result = await dispatch(nodeOf(), contextOf());
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /合流失败/);
  assert.match(result.error ?? "", /冲突/);
});

test("wait 抛错也不让 driver 挂掉", async () => {
  const dispatch = createLoopDispatch(
    depsOf({
      wait: async () => {
        throw new Error("管道断了");
      },
    }),
  );
  const result = await dispatch(nodeOf(), contextOf());
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /等 worker 失败/);
});
