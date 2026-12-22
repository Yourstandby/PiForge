import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "./sdk-adapter.ts";
import type { SubagentLifecycleEvent } from "../contract/domains/subagents.ts";
import {
  SubagentError,
  listSubagentPools,
  listSubagents,
  onSubagentsChange,
  reclaimSubagent,
  resetSubagentsForTest,
  setSubagentResident,
  spawnSubagent,
  stopAllSubagents,
  stopSubagent,
} from "./subagents.ts";
import { getSharedAuxRuntime, invalidateAuxRuntime } from "./aux-models.ts";
import { getCollabBoard } from "./collab-board.ts";
import { getAgentDir } from "./sdk-adapter.ts";

const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagents-"));
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = join(dir, "agent");
  invalidateAuxRuntime();
  return {
    dir,
    cleanup: async () => {
      await stopAllSubagents();
      resetSubagentsForTest();
      invalidateAuxRuntime();
      if (previous === undefined) delete process.env[AGENT_DIR_ENV];
      else process.env[AGENT_DIR_ENV] = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function registerFaux(providerId: string, texts: string[]) {
  const runtime = await getSharedAuxRuntime();
  const faux = fauxProvider({ provider: providerId, api: `${providerId}-api` });
  runtime.registerNativeProvider(faux.provider);
  faux.setResponses(texts.map((text) => fauxAssistantMessage(text)));
  return faux;
}

test("spawnSubagent runs an isolated child and returns its final answer", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-fixture", ["sub-agent final report"]);
    const events: SubagentLifecycleEvent[] = [];
    const off = onSubagentsChange((event) => {
      if (event) events.push(event);
    });
    try {
      const result = await spawnSubagent({
        name: "researcher",
        task: "Inspect src/index.ts and summarise it.",
        cwd: env.dir,
        parentSessionId: "parent-session",
        model: faux.getModel(),
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.agent.name, "researcher");
      assert.equal(result.agent.status, "completed");
      assert.match(result.text, /sub-agent final report/);
      const pools = listSubagentPools();
      const ownPool = pools["parent-session"];
      assert.ok(ownPool, "派活后这一场应有账本快照");
      assert.ok(ownPool.cap > 0, "场上限必须为正");
      assert.equal(ownPool.spent + ownPool.reserved + ownPool.remaining, ownPool.cap, "spent + reserved + remaining = cap");
      assert.equal(ownPool.reserved, 0, "收尾后预留要退回池子");
      assert.ok(result.agent.endedAt);
      assert.ok(result.agent.durationMs >= 0);
      // No test/build result in the report: the guardrail flags it, but the
      // sub-agent still completes (default is not to block).
      assert.equal(result.agent.verification?.verified, false);
      assert.match(result.agent.verification?.reason ?? "", /未找到/);
      assert.match(result.text, /UNVERIFIED/);

      assert.ok(events.some((event) => event.type === "subagent_started"));
      assert.ok(events.some((event) => event.type === "subagent_output"));
      const finished = events.find((event) => event.type === "subagent_finished");
      assert.ok(finished && finished.type === "subagent_finished");
      assert.equal(finished.agent.verification?.verified, false);

      const listed = listSubagents();
      const found = listed.find((agent) => agent.id === result.agent.id);
      assert.ok(found);
      assert.equal(found.status, "completed");
      assert.match(found.output, /sub-agent final report/);

      /* 左栏时间轴：开场一条 claim、收尾一条 answer，都只留一行摘要。 */
      const board = getCollabBoard(getAgentDir(), "parent-session");
      const entries = board.read({ limit: 50 }).entries;
      const claim = entries.find((entry) => entry.kind === "claim");
      const answer = entries.find((entry) => entry.kind === "answer");
      assert.ok(claim, "子 Agent 开场要写一条 claim");
      assert.equal(claim.author.role, "subagent");
      assert.equal(claim.author.name, "researcher");
      assert.ok(claim.summary && claim.summary.length <= 40);
      assert.ok(answer, "子 Agent 收尾要写一条 answer");
      assert.equal(answer.author.role, "subagent");
      assert.ok(answer.summary && answer.summary.length <= 40);
      assert.ok(answer.text.length <= 40, "左栏只放一行，全文进 detail");
      assert.match(answer.detail ?? "", /sub-agent final report/);
    } finally {
      off();
    }
  } finally {
    await env.cleanup();
  }
});

/**
 * 回收：收尾后明细必须放得掉，而且不能放成"记录消失" —— 面板上那一条要还在，
 * 只是工具明细/思考正文已经没人要读了。
 */
test("reclaimSubagent trims a finished record but keeps its conclusion", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-fixture-reclaim", [
      "Done: changed src/index.ts and the build passes.",
    ]);
    const result = await spawnSubagent({
      name: "reclaimer",
      task: "Make a change and report.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    assert.equal(result.ok, true, result.error);
    const id = result.agent.id;

    const before = listSubagents().find((agent) => agent.id === id);
    assert.ok(before);
    assert.equal(before.reclaimed, undefined);

    assert.equal(reclaimSubagent(id), true);

    const after = listSubagents().find((agent) => agent.id === id);
    assert.ok(after, "回收不能把记录从列表里抹掉");
    assert.equal(after.reclaimed, true);
    assert.deepEqual(after.toolCalls, [], "回收后不再留逐条工具调用");
    assert.equal(after.thoughts, undefined);
    /* 结论必须还在：人要读的就这一句。 */
    assert.match(after.output, /build passes|Done/);
    assert.equal(after.error, before.error);

    /* 再回收一次是幂等的，不该抛。 */
    assert.equal(reclaimSubagent(id), true);
  } finally {
    await env.cleanup();
  }
});

test("reclaimSubagent refuses a running record", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    /* faux 没有预设响应 → 会话挂住，正好停在运行中。 */
    const faux = await registerFaux("subagent-fixture-reclaim-running", []);
    const pending = spawnSubagent({
      name: "still-running",
      task: "Never finishes on its own.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    /* 等到它真的进 running 再试回收。 */
    for (let i = 0; i < 200; i += 1) {
      const running = listSubagents().find((agent) => agent.name === "still-running");
      if (running?.status === "running") {
        assert.equal(reclaimSubagent(running.id), false, "运行中的不能被回收");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await stopAllSubagents();
    await pending.catch(() => undefined);
  } finally {
    await env.cleanup();
  }
});

test("resident records are marked so pruning can spare them", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-fixture-resident", ["resident answer"]);
    const result = await spawnSubagent({
      name: "watched",
      task: "Stay observable.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    assert.equal(result.ok, true, result.error);
    const id = result.agent.id;

    assert.equal(setSubagentResident(id, true), true);
    assert.equal(listSubagents().find((agent) => agent.id === id)?.resident, true);

    assert.equal(setSubagentResident(id, false), true);
    assert.equal(listSubagents().find((agent) => agent.id === id)?.resident, false);

    /* 不存在的 id 不报错、返回 false —— 面板传的可能是已经淘汰的旧 id。 */
    assert.equal(setSubagentResident("no-such-agent", true), false);
  } finally {
    await env.cleanup();
  }
});

test("spawnSubagent keeps text-only test claims unverified", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-fixture-verified", [
      "Ran npm test: 5 passed, 0 failed.",
    ]);
    const result = await spawnSubagent({
      name: "verifier",
      task: "Check the test status.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.agent.verification?.verified, false);
    assert.match(result.agent.verification?.reason ?? "", /只有文本自述/);
    assert.match(result.text, /UNVERIFIED/);
  } finally {
    await env.cleanup();
  }
});

test("spawnSubagent validates inputs and the concurrency limit", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-fixture-limit", [
      "one",
      "two",
      "three",
      "four",
    ]);
    await assert.rejects(
      () =>
        spawnSubagent({
          name: "",
          task: "x",
          cwd: env.dir,
          parentSessionId: "parent",
          model: faux.getModel(),
        }),
      (error: unknown) => error instanceof SubagentError && /name/i.test(error.message),
    );
    await assert.rejects(
      () =>
        spawnSubagent({
          name: "a",
          task: "",
          cwd: env.dir,
          parentSessionId: "parent",
          model: faux.getModel(),
        }),
      (error: unknown) => error instanceof SubagentError && /taskPrompt/i.test(error.message),
    );

    const firstFour = [1, 2, 3, 4].map((index) =>
      spawnSubagent({
        name: `agent-${index}`,
        task: `task ${index}`,
        cwd: env.dir,
        parentSessionId: "parent",
        model: faux.getModel(),
      }),
    );
    await assert.rejects(
      () =>
        spawnSubagent({
          name: "agent-5",
          task: "task 5",
          cwd: env.dir,
          parentSessionId: "parent",
          model: faux.getModel(),
        }),
      (error: unknown) => error instanceof SubagentError && /limit/i.test(error.message),
    );
    const results = await Promise.all(firstFour);
    assert.ok(results.every((result) => result.ok), results.map((result) => result.error).join("\n"));
  } finally {
    await env.cleanup();
  }
});

test("non-git cwd falls back to a shared workspace instead of failing the spawn", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-isolation-fallback", ["done"]);
    const result = await spawnSubagent({
      name: "fallback",
      task: "Just answer.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
      tools: ["read"],
      availableTools: ["read"],
    });
    assert.equal(result.ok, true, "非 git 目录不该让派活失败");
    // 写权限的子 agent 默认要 worktree；拿不到就明说退回共享目录，而不是静默。
    assert.match(result.text, /Isolation: (shared working tree|unavailable)/);
  } finally {
    await env.cleanup();
  }
});

test("stopSubagent marks an unknown or finished child as not running", async () => {
  assert.equal(stopSubagent("does-not-exist"), false);
  assert.deepEqual(listSubagents(), []);
});

test("a spawned sub-agent is listed as running before it finishes (panel gets a card immediately)", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-live-fixture", ["first child report", "second child report"]);
    // 先跑完一个，制造"旧任务"。
    const done = await spawnSubagent({
      name: "finished-first",
      task: "Summarise the README.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    assert.equal(done.ok, true, done.error);

    /** started 事件触发的那一刻，面板应该已经能拿到这张 running 卡片。 */
    let snapshotAtStart: { status: string; task: string; isFirst: boolean } | null = null;
    const off = onSubagentsChange((event) => {
      if (event?.type !== "subagent_started") return;
      const listed = listSubagents();
      const live = listed.find((agent) => agent.id === event.agent.id);
      snapshotAtStart = live
        ? { status: live.status, task: live.task, isFirst: listed[0]?.id === live.id }
        : null;
    });
    let spawnedId = "";
    try {
      const result = await spawnSubagent({
        name: "live-one",
        task: "Inspect src/index.ts and summarise it.",
        cwd: env.dir,
        parentSessionId: "parent-session",
        model: faux.getModel(),
      });
      spawnedId = result.agent.id;
      assert.equal(result.ok, true, result.error);
    } finally {
      off();
    }

    assert.ok(snapshotAtStart, "subagent_started 必须在子 Agent 跑完之前就广播");
    const seen = snapshotAtStart as unknown as { status: string; task: string; isFirst: boolean };
    assert.equal(seen.status, "running", "卡片出现时就是 running");
    assert.equal(seen.task, "Inspect src/index.ts and summarise it.", "卡片带 target prompt");
    assert.equal(seen.isFirst, true, "新拉起的子 Agent 必须排在最上面");

    // 跑完之后状态收敛到 completed。
    const finished = listSubagents().find((agent) => agent.id === spawnedId);
    assert.equal(finished?.status, "completed");
  } finally {
    await env.cleanup();
  }
});

/**
 * 三条退出路径的文案必须各不相同（主 Agent 靠它区分「缺上下文」和「死循环」）：
 *   1. 轮数上限 → need_help + 已用轮数 + 最后一次有效动作 + 换/拆建议；
 *   2. progress-guard → need_help + 空转话术（不能和轮数上限长一样）；
 *   3. 正常完成 → 摘要 + 验证行，不能出现 need_help。
 */
test("turn cap returns a need_help report naming turns and the last effective action", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const { writeFileSync } = await import("node:fs");
    const target = join(env.dir, "note.txt");
    writeFileSync(target, "hello");
    const faux = await registerFaux("subagent-turn-cap", []);
    // 上限 + 缓冲 + 1：够跑满「预算轮 + 缓冲轮」再多一轮，确保是「轮数阀」而不是
    // 「响应耗尽」在起作用（缓冲轮见 agent-guards.checkTurnBudget 三态）。
    faux.setResponses(
      Array.from({ length: 24 }, () => fauxAssistantMessage([fauxToolCall("read", { path: target })])),
    );
    const result = await spawnSubagent({
      name: "turn-capped",
      task: "Keep reading the same file until the valve stops you.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
      tools: ["read"],
      availableTools: ["read"],
    });
    assert.equal(result.ok, false, "轮数上限必须走 ok:false");
    assert.match(result.text, /status: need_help/);
    // 预算 12 轮 + 缓冲 6 轮之后才硬拦：缓冲轮不是第二个上限，但也不能没有。
    const used = Number(/turns: (\d+)\/(\d+)/.exec(result.text)?.[1] ?? "0");
    assert.ok(used >= 13, `应至少跑 13 轮才触发上限，实际 ${used} 轮`);
    assert.ok(used > 12 + 6, `缓冲轮必须真的用上（预算 12 + 缓冲 6），实际 ${used} 轮`);
    assert.match(result.text, /last_action: read/);
    assert.match(result.text, /herdr_spawn/);
    // 回包要带预算一行：主 Agent 靠它判断「还会不会有下一轮」。
    assert.match(result.text, /budget: turns \d+\/12/);
    // 池余额也要在回包里：主 Agent 靠它决定还能不能再派一个。
    assert.match(result.text, /pool \d+(\.\d+)?k?\/\d+(\.\d+)?k? left/);
    // 交接单口径：这个子 Agent 只读了一次文件就触顶 → 必须点明「零改动 = 寻路失败」，
  // 而不是给一句泛泛的「拆成 2–3 个更小的子任务」（主 Agent 读了会以为加轮数就行）。
  assert.match(result.text, /全程没有任何文件改动/);
    assert.doesNotMatch(result.text, /was cancelled\./, "禁止再出现静默取消的空话");
  } finally {
    await env.cleanup();
  }
});

test("progress-guard report is distinguishable from the turn-cap report", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-progress", []);
    // tool_search 是「元动作」：不算进展，所以连续几轮就会被 progress-guard 停掉。
    faux.setResponses(
      Array.from({ length: 8 }, () => fauxAssistantMessage([fauxToolCall("tool_search", { query: "x" })])),
    );
    const result = await spawnSubagent({
      name: "spinner",
      task: "Spin on meta actions without touching any file.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
      tools: ["read"],
      availableTools: ["read"],
    });
    assert.equal(result.ok, false);
    assert.match(result.text, /status: need_help/);
    assert.match(result.text, /空转中断|无进展/);
    assert.match(result.text, /last_action: 无（从未调用过任何工具）/, "元动作不能被当成有效动作");
    assert.doesNotMatch(result.text, /轮数上限/, "空转必须先于轮数上限结算");
    assert.doesNotMatch(result.text, /拆成 2–3 个更小的子任务/, "文案不能和轮数上限路径相同");
  } finally {
    await env.cleanup();
  }
});

test("a completed sub-agent never reports need_help", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-completed", ["all good: nothing to change"]);
    const result = await spawnSubagent({
      name: "finisher",
      task: "Answer with a short conclusion.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    assert.equal(result.ok, true);
    assert.match(result.text, /Sub-agent "finisher" completed\./);
    assert.match(result.text, /Verification: /);
    assert.doesNotMatch(result.text, /status: need_help/);
    assert.doesNotMatch(result.text, /轮数上限|空转中断/);
  } finally {
    await env.cleanup();
  }
});
test("续跑：上一轮的消息快照会被重放给下一轮", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-history", ["first answer", "second answer"]);
    const first = await spawnSubagent({
      name: "round-1",
      task: "第一轮任务",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
    });
    assert.equal(first.ok, true, first.error);
    const history = first.messages ?? [];
    assert.ok(history.length > 0, "子会话必须回传消息快照");

    const second = await spawnSubagent({
      name: "round-2",
      task: "接着改",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
      history,
      maxTurns: null,
    });
    assert.equal(second.ok, true, second.error);
    assert.ok(
      (second.messages?.length ?? 0) > history.length,
      "续跑会话必须带上上一轮的消息再新增本轮",
    );
  } finally {
    await env.cleanup();
  }
});

test("requestSeq 指向不存在的黑板条目时明确报错", async () => {
  const env = setupEnv();
  try {
    await assert.rejects(
      spawnSubagent({ name: "x", task: "t", cwd: env.dir, parentSessionId: "p-none", requestSeq: 999 }),
      /找不到 seq=999/,
    );
  } finally {
    await env.cleanup();
  }
});

test("黑板 request:people 的 budget: 作为下游上下文预算", { timeout: 30000 }, async () => {
  const env = setupEnv();
  try {
    const faux = await registerFaux("subagent-fixture", ["budgeted report"]);
    const board = getCollabBoard(getAgentDir(), "parent-session");
    const asked = board.post({
      author: { id: "user:local", name: "You", role: "user" },
      kind: "task",
      text: "need a hand",
      refs: ["request:people", "budget:100000"],
    });
    const result = await spawnSubagent({
      name: "researcher",
      task: "Do the thing.",
      cwd: env.dir,
      parentSessionId: "parent-session",
      model: faux.getModel(),
      requestSeq: asked.seq,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.agent.budget?.contextTokens, 100_000);
  } finally {
    await env.cleanup();
  }
});
