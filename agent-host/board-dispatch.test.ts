import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import {
  MAX_FLOW_HOPS,
  dispatchSeatAgents,
  isNewBatchStart,
  flowHopsFor,
  planSeatDispatch,
  resetBoardDispatchForTest,
} from "./board-dispatch.ts";

/**
 * 失败分支会往会话黑板写一条 note。测试必须把 agent 目录指到临时目录，
 * 否则会写进本机真实的 ~/.pi/agent/collab —— 上一版就是这么在真实黑板上留下
 * 两条 "QA 自动派活失败：boom" 的。
 */
const agentDir = mkdtempSync(join(tmpdir(), "pi-board-dispatch-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 1,
    at: 1_000,
    kind: "task",
    text: "拆一下",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

/**
 * 契约在 fc3fe0a 之后变了：派活必须声明改动范围，Host 判不了就拒（见
 * docs/collab-routing-design.md）。这组用例本来考的是"谁被叫醒"，不是范围判定，
 * 于是统一补一份范围与索引——范围本身的行为由 board-dispatch-scope.test.ts 专门覆盖。
 */
const SCOPE_INDEX = ["lib/a.ts", "components/Login.tsx"];
function withScope(input: Parameters<typeof dispatchSeatAgents>[0]) {
  const declared =
    (input.entry.assign ?? []).some((item) => (item.files ?? []).length > 0) || /改动范围/.test(input.entry.text);
  const scoped = declared ? input.entry : { ...input.entry, text: input.entry.text + "\n改动范围：lib/a.ts" };
  /* queue: null —— 这组用例断言的是同步的 spawn 调用；队列行为由
     board-dispatch-default-queue.test.ts 专门覆盖。 */
  return dispatchSeatAgents({ index: SCOPE_INDEX, queue: null, ...input, entry: scoped });
}

test("工作区锁在别的活进程手里时拒绝派活：不许两个会话同时派 agent 改同一批文件", async () => {
  resetBoardDispatchForTest();
  const cwd = mkdtempSync(join(tmpdir(), "pi-lock-block-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  /* 父进程活着、又不是自己 —— 用来模拟"另一个还在跑的会话"。 */
  writeFileSync(join(cwd, ".pi", "session.lock"), process.ppid + " " + Date.now() + "\n", "utf8");
  const spawned: string[] = [];
  try {
    const started = await dispatchSeatAgents({
      sessionId: "lock-blocked",
      entry: entry({
        seq: 91,
        text: "@UI 登录页按钮错位了，改一下 components/Login.tsx",
        refs: ["assign:ui"],
      }),
      cwd,
      index: SCOPE_INDEX,
      spawn: async (input) => {
        spawned.push(input.name);
        return {};
      },
      queue: null,
    });
    assert.deepEqual(started, []);
    assert.deepEqual(spawned, [], "锁不在自己手里，一个 agent 都不许拉起");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("结构化 assign 优先：只认团队席位，任务书由 Host 拼", () => {
  resetBoardDispatchForTest();
  const targets = planSeatDispatch(
    entry({
      assign: [
        { seat: "Coder", task: "实现 backpressure" },
        { seat: "路人甲", task: "不该出现" },
        { seat: "coder", task: "重复席位" },
      ],
    }),
  );
  assert.deepEqual(targets.map((target) => target.seat), ["coder"]);
  assert.match(targets[0]!.task, /backpressure/);
});

test("gate 的自动催办不是派活，也不会另起一批", () => {
  resetBoardDispatchForTest();
  const nudge = entry({
    text: "gate 还阻塞在这些条件上，请补齐： 全部子 Agent 通过校验\n席位：Coder（实现 · 改造）；QA（回归）",
  });
  assert.deepEqual(planSeatDispatch(nudge), []);
  assert.equal(isNewBatchStart(nudge), false);
  assert.deepEqual(planSeatDispatch(entry({ text: "Gate is still blocked — please close: deliver" })), []);
  assert.equal(isNewBatchStart(entry({ text: "@coder 实现 backpressure" })), true);
});

test("人写的 note 也算派活：@seat 开头或句中点名，artifact/claim/grant 不动", () => {
  resetBoardDispatchForTest();
  assert.equal(planSeatDispatch(entry({ kind: "note", text: "@coder 改一下" })).length, 1);
  // 人用问句派活是常态，不能因为类型是 answer/question 就沉底
  assert.equal(planSeatDispatch(entry({ kind: "answer", text: "@coder 改一下" })).length, 1);
  assert.deepEqual(planSeatDispatch(entry({ kind: "grant", text: "@coder 改一下" })), []);
  // 句中点名：人在面板里习惯先描述再 @人
  const inline = planSeatDispatch(entry({ kind: "note", text: "附件还是 404，@coder 你看下这块" }));
  assert.equal(inline.length, 1);
  assert.equal(inline[0]!.seat, "coder");
  assert.match(inline[0]!.task, /附件还是 404/);
  // 只有 mention 没有正文 = 不是派活
  assert.deepEqual(planSeatDispatch(entry({ kind: "note", text: "@coder" })), []);
  // 邮箱类的 @ 不是 mention
  assert.deepEqual(planSeatDispatch(entry({ kind: "note", text: "发到 a@coders.io 就行" })), []);
  const mentioned = planSeatDispatch(entry({ text: "@coder 改一下 drain()" }));
  assert.equal(mentioned.length, 1);
  assert.equal(mentioned[0]!.seat, "coder");
  assert.match(mentioned[0]!.task, /drain/);
  // 认不出的席位不瞎派
  assert.deepEqual(planSeatDispatch(entry({ text: "@someone 随便改改" })), []);
});

test("幂等：同一个 seq 只派一次，换了 seq 才再派；失败允许重试", async () => {
  resetBoardDispatchForTest();
  const calls: Array<{ name: string; parentSessionId: string }> = [];
  let fail = true;
  const spawn = async (input: { name: string; parentSessionId: string }) => {
    if (fail) throw new Error("boom");
    calls.push({ name: input.name, parentSessionId: input.parentSessionId });
    return {};
  };
  const row = entry({ seq: 7, assign: [{ seat: "QA", task: "跑回归" }] });

  // 第一次失败 → 允许重试
  assert.deepEqual(await withScope({ sessionId: "s1", entry: row, cwd: "/repo", spawn }), []);
  fail = false;
  assert.deepEqual(await withScope({ sessionId: "s1", entry: row, cwd: "/repo", spawn }), ["QA"]);
  // 同 seq 再来一次：不重复派
  assert.deepEqual(await withScope({ sessionId: "s1", entry: row, cwd: "/repo", spawn }), []);
  // 新 seq 是新的派活
  assert.deepEqual(
    await withScope({ sessionId: "s1", entry: { ...row, seq: 8 }, cwd: "/repo", spawn }),
    ["QA"],
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.parentSessionId, "s1");
});

test("自动流转：人写的 impl 交接叫醒 QA，席位自己的产出不再接棒，到跳数上限停", async () => {
  resetBoardDispatchForTest();
  const calls: string[] = [];
  const spawn = async (input: { name: string }) => {
    calls.push(input.name);
    return {};
  };
  const fromHuman = entry({ seq: 21, text: "登录改完了", refs: ["impl"], author: { id: "human", name: "我", role: "user" } });
  /**
   * 显式关掉：一动不动。
   *
   * 自动流转现在默认开（人的工作流是 A 干完交给 B），所以这里必须显式写 0。
   * 同时连自动导流一起关（PIFORGE_AUTO_DELEGATE=0）：那条兜底会把"人说了话但没点名"
   * 的请求按文件索引分给 Coder/UI —— 它是独立功能，不在这一条的断言范围内。
   * 导流自己的行为由 board-dispatch-derive.test.ts 覆盖。
   */
  assert.deepEqual(
    await withScope({
      sessionId: "auto",
      entry: fromHuman,
      cwd: "/repo",
      spawn,
      env: { PIFORGE_AUTO_DELEGATE: "0", PIFORGE_SEAT_AUTOROUTE: "0" },
    }),
    [],
  );
  // 开了开关：自动叫醒 QA
  assert.deepEqual(
    await withScope({ sessionId: "auto", entry: fromHuman, cwd: "/repo", spawn, env: { PIFORGE_SEAT_AUTOROUTE: "1" } }),
    ["QA"],
  );
  assert.equal(flowHopsFor("auto"), 1);

  // QA 自己的产出（作者 role=seat）：不再接棒，套娃到此为止
  const fromSeat = entry({
    seq: 22,
    text: "回归通过",
    refs: ["impl", "seat:qa"],
    author: { id: "seat:qa", name: "QA", role: "subagent" },
  });
  assert.deepEqual(
    await withScope({ sessionId: "auto", entry: fromSeat, cwd: "/repo", spawn, env: { PIFORGE_SEAT_AUTOROUTE: "1" } }),
    [],
  );

  /**
   * 跳到上限就不再自动派：接力链必须有终点。
   *
   * 这一段关掉自动导流（PIFORGE_AUTO_DELEGATE=0）：到顶之后"不派"是这一条的断言，
   * 而导流兜底会让同一条人话改由 Coder/UI 接（那是另一个功能，见 board-dispatch-derive.test.ts）。
   */
  resetBoardDispatchForTest();
  const capEnv = { PIFORGE_SEAT_AUTOROUTE: "1", PIFORGE_AUTO_DELEGATE: "0" };
  const chain = (seq: number) =>
    entry({ seq, text: "交接", refs: ["impl"], author: { id: "human", name: "我", role: "user" } });
  for (let i = 0; i < 3; i += 1) {
    await withScope({ sessionId: "cap", entry: chain(30 + i), cwd: "/repo", spawn, env: capEnv });
  }
  assert.equal(flowHopsFor("cap"), MAX_FLOW_HOPS);
  assert.deepEqual(
    await withScope({ sessionId: "cap", entry: chain(40), cwd: "/repo", spawn, env: capEnv }),
    [],
  );
});

test("明确点名优先于自动流转", () => {
  const row = entry({ text: "@coder 改一下", refs: ["impl"] });
  assert.equal(planSeatDispatch(row).length, 1);
  assert.equal(planSeatDispatch(row)[0]!.seat, "coder");
});

/**
 * 人从面板 @ 席位派活：那条记录只带 `assign:<seat>` ref，**永远带不了 assign[].files**
 * （面板输入框没有文件选择）。所以「有没有显式点名」不能当作「有没有写范围」的替身：
 * 一旦如此，人 @ 席位的活 100% 被 resolveChangeScope 判成 scope 拒掉，主 Agent 只好自己干。
 * 判据换成「有没有拿到任何范围线索」：正文里写了真实路径就交给 Host 推导。
 */
test("点名派活但只写了 assign ref：正文里的真实路径仍能被 Host 推导成范围", async () => {
  resetBoardDispatchForTest();
  const started = await dispatchSeatAgents({
    sessionId: "named-with-path",
    entry: entry({
      seq: 71,
      text: "@UI 登录页按钮错位了，改一下 components/Login.tsx",
      refs: ["assign:ui"],
    }),
    cwd: "/repo",
    index: SCOPE_INDEX,
    spawn: async () => ({}),
    queue: null,
  });
  assert.deepEqual(started, ["UI"]);
});

test("点名派活且正文没有任何路径线索：不 spawn，照旧回问人要范围", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "named-no-path",
    entry: entry({
      seq: 72,
      text: "@UI 登录页那个问题处理一下",
      refs: ["assign:ui"],
    }),
    cwd: "/repo",
    index: SCOPE_INDEX,
    spawn: async (input) => {
      spawned.push(input.name);
      return {};
    },
    queue: null,
  });
  assert.deepEqual(started, [], "没有范围线索时该由 resolveChangeScope 硬拒");
  assert.deepEqual(spawned, [], "回问人的那一步不该拉起子 Agent");
});

test("席位派活的隔离方式显式声明：写代码的席位要 worktree，只读席位用 shared", async () => {
  /*
   * 3b（每席位一棵 worktree）以前靠 spawnSubagent 内部按「有没有写工具」去推。
   * 推导的默认值改一次，四个席位就会同时落到父 checkout 上互相覆盖，而且没有任何
   * 地方能看出这件事发生过 —— 派活侧显式声明，改默认值也撞不掉隔离。
   */
  resetBoardDispatchForTest();
  const seen: { name: string; isolate?: string }[] = [];
  const spawn = async (input: { name: string; isolate?: string }) => {
    seen.push({ name: input.name, ...(input.isolate ? { isolate: input.isolate } : {}) });
    return {};
  };
  await withScope({
    sessionId: "isolate",
    entry: entry({ seq: 61, text: "实现登录页\n改动范围：lib/a.ts", refs: [], assign: [{ seat: "coder", task: "实现登录页", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    spawn,
    env: { PIFORGE_SEAT_AUTOROUTE: "0" },
  });
  assert.equal(seen[0]?.name, "Coder");
  assert.equal(seen[0]?.isolate, "worktree");
});

