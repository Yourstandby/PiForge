import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "@contract/domains/board";
import type { SubagentView } from "@contract/domains/subagents";
import {
  avatarForId,
  buildView,
  formatDuration,
  groupStream,
  liveCounts,
  mergeReceipts,
  shortName,
  visibleRefs,
  type CollabStreamItem,
} from "./model.ts";

function subagent(overrides: Partial<SubagentView> & { id: string; name: string }): SubagentView {
  return {
    task: "task",
    parentSessionId: "s1",
    status: "running",
    startedAt: 1_000,
    endedAt: null,
    durationMs: 0,
    output: "",
    toolCalls: [],
    ...overrides,
  };
}

function entry(seq: number, kind: BoardEntry["kind"], at: number, text = "t"): BoardEntry {
  return { seq, at, kind, text, author: { id: "a1", name: "A1", role: "subagent" } };
}

/**
 * 派生视图是纯函数：同一份数据 + 同一个 now 必须得出同一个结果。
 * 固定时刻而不是 Date.now()，否则与时长相关的断言会随运行时刻漂。
 */
const FIXED_NOW = 1_000_000;


test("buildView 把主 Agent 放第一位，子级按启动时间排", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    sessionTitle: "重构鉴权",
    subagents: [
      subagent({ id: "b", name: "B", startedAt: 2_000 }),
      subagent({ id: "a", name: "A", startedAt: 1_000 }),
    ],
    fleet: [],
    board: [],
  });
  assert.deepEqual(view.agents.map((agent) => agent.name), ["Director", "A", "B"]);
  assert.equal(view.agents[0]!.sessionLabel, "重构鉴权");
  assert.equal(view.agents[0]!.id, "session:s1");
  assert.equal(view.agents[0]!.children.length, 2);
  assert.deepEqual(view.handoffs, [
    { from: "session:s1", to: "a" },
    { from: "session:s1", to: "b" },
  ]);
});

test("只收本会话派生的 agent，别的会话不串台", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      subagent({ id: "a", name: "A" }),
      subagent({ id: "x", name: "X", parentSessionId: "s2" }),
    ],
    fleet: [],
    board: [],
  });
  assert.deepEqual(view.agents.map((agent) => agent.id), ["session:s1", "a"]);
});

test("状态与归档：运行中带工具是 working，完成未校验是 blocked + unverified", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      subagent({
        id: "run",
        name: "run",
        toolCalls: [{ id: "t1", name: "bash", status: "running", startedAt: 1, endedAt: null }],
      }),
      subagent({
        id: "done",
        name: "done",
        status: "completed",
        endedAt: 5_000,
        verification: { verified: false, checkedAt: 5_000, reason: "no tests", evidence: [], required: true },
        /* 真跑过活的终局才算「完成未校验」；空转见下面那条用例。 */
        toolCalls: [{ id: "t2", name: "bash", status: "ok", startedAt: 1, endedAt: 2 }],
      }),
    ],
    fleet: [],
    board: [],
  });
  const run = view.byId["run"]!;
  const done = view.byId["done"]!;
  assert.equal(run.status, "working");
  assert.equal(run.state, "active");
  assert.equal(done.status, "blocked");
  assert.equal(done.state, "archived");
  assert.equal(done.unverified, true);
  assert.equal(done.progress, 100);
  // 主 Agent 被 blocked 的子级拉成 blocked —— 这正是需要人看的那一格。
  assert.equal(view.agents[0]!.status, "blocked");
  assert.deepEqual(
    { total: view.counts.total, active: view.counts.active, archived: view.counts.archived, unverified: view.counts.unverified },
    { total: 2, active: 1, archived: 1, unverified: 1 },
  );
});

test("主 Agent 在跑：Director 跟着变 working，不被子级统计漏掉", () => {
  const idle = buildView({ now: FIXED_NOW, sessionId: "s1", subagents: [], fleet: [], board: [] });
  assert.equal(idle.agents[0]!.status, "idle");

  const running = buildView({ now: FIXED_NOW, sessionId: "s1", subagents: [], fleet: [], board: [], parentWorking: true });
  assert.equal(running.agents[0]!.status, "working");

  // 子 Agent 卡住是更强的信号：活跃态不能把它盖成一片绿。
  const blocked = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [subagent({ id: "x", name: "X", status: "failed", endedAt: 5_000 })],
    fleet: [],
    board: [],
    parentWorking: true,
  });
  assert.equal(blocked.agents[0]!.status, "blocked");
});

test("子 Agent 的进行中正文进流水：带 streaming 标记，落定后由正式条目接管", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [subagent({ id: "w", name: "W", streaming: "正在写第 3 节" })],
    fleet: [],
    board: [],
  });
  const row = view.stream.find((item) => item.streaming);
  assert.ok(row, "流水里要有一条进行中条目");
  assert.equal(row!.text, "正在写第 3 节");
  assert.equal(row!.authorId, "w", "作者必须是那个子 Agent，不能归到主 Agent 名下");
});

test("预算随视图透传：子 Agent 卡片能印出「已用/额度」", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      subagent({
        id: "run",
        name: "run",
        budget: { contextTokens: 24_000, maxTurns: 12, tier: "normal", usedTokens: 18_200, turns: 5 },
      }),
    ],
    fleet: [],
    board: [],
  });
  assert.deepEqual(view.byId["run"]!.budget, {
    contextTokens: 24_000,
    maxTurns: 12,
    tier: "normal",
    usedTokens: 18_200,
    turns: 5,
  });
  // 没有预算的老数据/占位席位不能凭空长出一个 0/0 徽标。
  assert.equal(view.agents[0]!.budget, undefined);
});

test("显示层口径：liveCounts 把主 Agent 算进去，counts 仍只数子级", () => {
  const idle = buildView({ now: FIXED_NOW, sessionId: "s1", subagents: [], fleet: [], board: [] });
  assert.deepEqual(liveCounts(idle), { total: 1, active: 0, working: 0 }, "只有主 Agent 在场，分母也得算他");

  const running = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [],
    parentWorking: true,
  });
  assert.deepEqual(liveCounts(running), { total: 1, active: 1, working: 1 }, "主 Agent 在跑，顶栏不能还是「0 执行中」");

  const busy = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      subagent({ id: "run", name: "run", toolCalls: [{ id: "t1", name: "bash", status: "running", startedAt: 1, endedAt: null }] }),
    ],
    fleet: [],
    board: [],
    parentWorking: true,
  });
  assert.deepEqual(liveCounts(busy), { total: 2, active: 2, working: 2 }, "主 Agent + 一个在跑的子级 = 2，且不能是 2/1");
  assert.equal(busy.counts.active, 1, "counts 仍是子级口径：gate 的 idle 条件看这个");
});

test("左栏与右栏的 Director 用同一张脸：黑板 author.id 归一到父节点", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [
      {
        seq: 1,
        at: 1_000,
        kind: "answer",
        text: "改完了",
        author: { id: "agent:s1", name: "主 Agent", role: "parent" },
      },
      {
        seq: 2,
        at: 2_000,
        kind: "note",
        text: "子 Agent 的汇报",
        author: { id: "subagent-abc", name: "Coder", role: "subagent" },
      },
    ],
  });
  const parent = view.agents[0]!;
  const parentLine = view.stream.find((item) => item.id === "board:1")!;
  assert.equal(parentLine.authorId, parent.id, "作者 id 必须归一到父节点");
  assert.deepEqual(avatarForId(parentLine.authorId), parent.avatar, "两边头像必须同源");
  // 子 Agent 的 id 保持原样：归一是主 Agent 的规矩，不是所有人的。
  assert.equal(view.stream.find((item) => item.id === "board:2")!.authorId, "subagent-abc");
});

test("gate：没有子 Agent 时 verify 视为通过（空集不阻塞）", () => {
  const view = buildView({ now: FIXED_NOW, sessionId: "s1", subagents: [], fleet: [], board: [] });
  assert.equal(view.gate.conditions.find((c) => c.id === "verify")?.pass, true);
  // 空板仍然卡在「没有交付物」上，这是真实缺口，不是逻辑缺陷。
  assert.deepEqual(view.gate.blockedBy, ["deliver"]);
});

test("gate：四个条件全过才 open，阻塞项按条件顺序列出", () => {
  const blocked = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [subagent({ id: "a", name: "A" })],
    fleet: [],
    board: [entry(1, "question", 1_000)],
  });
  assert.equal(blocked.gate.state, "blocked");
  /**
   * 在跑的子 Agent 不再算 verify 未过：条件说的是「全部通过校验」，还在跑的既没通过
   * 也没失败，不该被当成阻塞证据（旧写法的 archived === children.length 就是那个 Bug）。
   * 它由 idle 条件单独记账。
   */
  assert.deepEqual(blocked.gate.blockedBy, ["deliver", "quiet", "idle"]);

  const open = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      subagent({
        id: "a",
        name: "A",
        status: "completed",
        endedAt: 2_000,
        verification: { verified: true, checkedAt: 2_000, reason: "ok", evidence: [] },
      }),
    ],
    fleet: [],
    board: [entry(1, "artifact", 1_000), entry(2, "question", 1_100), entry(3, "answer", 1_200)],
  });
  assert.equal(open.gate.state, "open");
  assert.deepEqual(open.gate.blockedBy, []);
});

test("流按时间排，黑板与工具调用都在；同作者 2 分钟内并组", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      subagent({
        id: "a",
        name: "A",
        startedAt: 2_500,
        toolCalls: [
          { id: "t1", name: "bash", status: "ok", startedAt: 3_000, endedAt: 3_100, detail: "npm test" },
        ],
      }),
    ],
    fleet: [],
    board: [entry(1, "claim", 1_000, "改 auth.ts"), entry(2, "answer", 2_000, "收到")],
  });
  assert.deepEqual(view.stream.map((item) => item.kind), ["board", "board", "recruit", "tool"]);
  assert.equal(view.stream[3]!.detail, "npm test");
  assert.equal(view.stream[3]!.tone, "ok");
  // 派生记录挂在主 Agent 名下；黑板作者 a1、工具调用作者 a 各一组。
  assert.equal(view.stream[2]!.authorId, "session:s1");
  assert.equal(view.groups.length, 3);
  assert.equal(view.groups[0]!.items.length, 2);
});

test("groupStream 超过间隔会重新起头", () => {
  const groups = groupStream([
    { id: "1", at: 0, kind: "board", authorId: "x", authorName: "X", role: "subagent", text: "", tone: "info" },
    { id: "2", at: 200_000, kind: "board", authorId: "x", authorName: "X", role: "subagent", text: "", tone: "info" },
  ]);
  assert.equal(groups.length, 2);
});

test("头像与时长派生稳定", () => {
  assert.deepEqual(avatarForId("agent-42"), avatarForId("agent-42"));
  assert.match(avatarForId("").illusId, /^[a-z]+$/);
  assert.equal(formatDuration(59_000), "59s");
  assert.equal(formatDuration(61_000), "1m01s");
  assert.equal(formatDuration(3_700_000), "1h01m");
});

test("交付清单：task 声明 + 同 ref 的 artifact 收口", () => {
  const author = { id: "a1", name: "A1", role: "parent" as const };
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [
      { seq: 1, at: 1, kind: "task", text: "CLI 参数", refs: ["task:cli"], author },
      { seq: 2, at: 2, kind: "artifact", text: "done", refs: ["task:cli"], author },
      { seq: 3, at: 3, kind: "task", text: "文档", refs: ["task:docs"], author },
    ],
  });
  assert.deepEqual(
    view.tasks.map((task) => [task.id, task.label, task.done]),
    [
      ["cli", "CLI 参数", true],
      ["docs", "文档", false],
    ],
  );
});
test("被人停掉的子 Agent 不算未通过校验，gate 的 verify 不再永久卡住", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    sessionTitle: "重构鉴权",
    subagents: [subagent({ id: "u", name: "UI", status: "cancelled", endedAt: 2_000 })],
    fleet: [],
    board: [entry(1, "artifact", 1_000)],
  });
  const verify = view.gate.conditions.find((condition) => condition.id === "verify");
  assert.equal(verify?.pass, true);
  const ui = view.agents[1]!;
  assert.equal(ui.unverified, false);
  assert.equal(ui.status, "idle");
});

/** 纯序号锚点（#4）是给 Agent 回溯的内部引用，渲染出来像正文残片，不外显。 */
test("shortName 截断 uuid，留住可辨认的前缀，人名不动", () => {
  assert.equal(shortName("01a249ac-0ff8-769c-8772-a5697a69c167"), "01a249ac…");
  assert.equal(shortName("主 Agent"), "主 Agent");
  assert.equal(shortName("  Coder  "), "Coder");
});

test("派活回执并入它复述的那条派活：只认硬锚点", () => {
  const item = (over: Record<string, unknown>) =>
    ({ kind: "board", at: 1_000, tone: "info", authorId: "session:s", authorName: "Director", ...over }) as CollabStreamItem;
  /* 正向：同一作者、正文指名 #3、#3 是派活。 */
  const items = [
    item({ seq: 3, id: "board:3", text: "@Coder 改计量口径", assign: [{ seat: "Coder", task: "改计量口径" }] }),
    item({ seq: 4, id: "board:4", text: "已派给 Coder（黑板 #3，assign:seat:coder）" }),
  ];
  mergeReceipts(items);
  assert.equal(items[1]!.mergedInto, 3);

  /* 反向：#9 不存在 → 不动（宁可多一条，也不把内容吞掉）。 */
  const ghost = [item({ seq: 8, id: "board:8", text: "承接 #9 的结论" })];
  mergeReceipts(ghost);
  assert.equal(ghost[0]!.mergedInto, undefined);

  /* 反向：指向的那条不是派活（普通汇报）→ 不动。 */
  const plain = [
    item({ seq: 10, id: "board:10", text: "这轮看完了，没问题" }),
    item({ seq: 11, id: "board:11", text: "就 #10 说的" }),
  ];
  mergeReceipts(plain);
  assert.equal(plain[1]!.mergedInto, undefined);

  /* 反向：换了个作者 → 不动（别人的引用不是同一条派活的复述）。 */
  const other = [
    item({ seq: 12, id: "board:12", text: "@Coder 改文案", assign: [{ seat: "Coder", task: "改文案" }] }),
    item({ seq: 13, id: "board:13", authorId: "subagent-x", authorName: "Coder", text: "收到 #12" }),
  ];
  mergeReceipts(other);
  assert.equal(other[1]!.mergedInto, undefined);

  /* 反向：自己就是派活时永远不算回执。 */
  const self = [item({ seq: 14, id: "board:14", text: "@QA 跑 #7", assign: [{ seat: "QA", task: "跑 #7" }] })];
  mergeReceipts(self);
  assert.equal(self[0]!.mergedInto, undefined);
});

test("visibleRefs 过滤内部锚点，保留真实引用", () => {
  assert.deepEqual(visibleRefs(["#4"]), []);
  assert.deepEqual(visibleRefs(["#12", "subagent-9f3a4b2c", "lib/collab/model.ts"]), [
    "subagent-9f3a4b2c",
    "lib/collab/model.ts",
  ]);
  /* 内部锚点不再是芯片：`blocked-missing-s**` 那种截断的内部词读不出任何东西。 */
  assert.deepEqual(visibleRefs(["blocked-missing-scope", "reason:no-files", "scope-nudge"]), []);
  assert.deepEqual(visibleRefs(["assign:seat:coder", "task:t1", "batch:7"]), []);
  /*
   * 面板自己写的派活结果（`dispatch:miss` / `dispatch:failed`）是状态事实，不是引用：
   * 正文那句话已经把事情说清楚了，再挂一个 `dispatch-miss` 芯片只会让人读不懂。
   * 用 `前缀:值` 而不是裸名，就是为了自动落进上面这条锚点规则，不必再维护一份白名单。
   */
  assert.deepEqual(visibleRefs(["dispatch:miss", "dispatch:failed"]), []);
  /* Windows 路径也是「字母 + 冒号」，别把真文件一起滤掉。 */
  assert.deepEqual(visibleRefs(["C:/repo/lib/a.ts"]), ["C:/repo/lib/a.ts"]);
  assert.deepEqual(visibleRefs(undefined), []);
});

test("主 Agent 的席位名恒为 Director：口语名不再漏成「第二个主 Agent」", () => {
  // 旧记录 / 别的入口写进来的名字五花八门，都归到同一个固定席位。
  const names = ["主 Agent", "Director", "0f8bc2a1-1111-2222", "parent-agent"];
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: names.map((name, index) => ({
      seq: index + 1,
      at: 1_000 + index,
      kind: "answer" as const,
      text: `第 ${index} 条`,
      author: { id: "a1", name, role: "parent" as const },
    })),
  });
  const shown = view.stream.map((item) => item.authorName);
  assert.deepEqual(new Set(shown), new Set(["Director"]));
});

test("note 类回复渲染正文，不被 20 字摘要顶掉", () => {
  // 正文才是回答；summary 只是「这条讲什么」的提醒，顶替正文会被硬切成半句。
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [
      {
        seq: 1,
        at: 1_000,
        kind: "answer",
        text: "第一行是完整回答的开头，后面还有很长一段结论需要读到。\n第二行带更多细节。",
        summary: "第一行是完整回答…",
        author: { id: "a1", name: "主 Agent", role: "parent" },
      },
    ],
  });
  const note = view.stream.find((item) => item.kind === "board");
  assert.ok(note);
  assert.match(note.text, /第二行带更多细节/);
});

test("没标校验义务的终局不红：卡片 idle、gate 也不计入", () => {
  const done = (id: string, verification: SubagentView["verification"]) =>
    subagent({
      id,
      name: id,
      status: "completed",
      endedAt: 4_000,
      verification,
      toolCalls: [{ id: "t-" + id, name: "bash", status: "ok", startedAt: 1, endedAt: 2 }],
    });
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [
      /* 只引用了测试文件/命令、没贴结果：Host 标 required:false。 */
      done("weak", { verified: false, checkedAt: 4_000, reason: "只引用了测试文件或命令", evidence: [], required: false }),
      /* 旧记录：根本没有 required 字段。归档后删不掉，不能让它永久卡住 gate。 */
      done("legacy", { verified: false, checkedAt: 4_000, reason: "no tests", evidence: [] }),
    ],
    fleet: [],
    board: [entry(1, "artifact", 1_000)],
  });

  for (const id of ["weak", "legacy"]) {
    const agent = view.byId[id]!;
    assert.equal(agent.status, "idle", id + "：没有校验义务就不该红");
    assert.equal(agent.unverified, true, "「没验过」这个事实仍然记着，只是不算阻塞证据");
  }
  assert.equal(view.gate.conditions.find((condition) => condition.id === "verify")?.pass, true);
  assert.equal(view.agents[0]!.status, "idle", "子级不红，Director 也不该被拉红");
});

test("空转的 completed 不算阻塞：一轮工具都没跑不是「做完但没过校验」", () => {
  const view = buildView({ now: FIXED_NOW,
    sessionId: "s1",
    subagents: [subagent({ id: "z", name: "Z", status: "completed", endedAt: 3_000 })],
    fleet: [],
    board: [entry(1, "artifact", 1_000)],
  });
  const z = view.byId["z"]!;
  assert.equal(z.toolTotal, 0);
  assert.equal(z.status, "idle", "没跑任何工具的终局不该让节点永久红着");
  /**
   * unverified 保持 true（它确实是「归档了却没通过校验」），只是不再进 gate：
   * 状态与 gate 证据是两个问题，混在一起就会为了消红而撒谎说它验过了。
   */
  assert.equal(z.unverified, true);
  assert.equal(view.gate.conditions.find((c) => c.id === "verify")?.pass, true);
});

test("截断只切过程，不切结论：溢出时派活/黑板记录必须留下", () => {
  /* 一条很早的派活 + 一条很早的答复，后面跟 300 条工具行 —— 一轮跑完就是这个形状。 */
  const noisy = subagent({
    id: "coder",
    name: "Coder",
    startedAt: 1_000,
    toolCalls: Array.from({ length: 300 }, (_, index) => ({
      id: "t" + index,
      name: "bash",
      status: "ok" as const,
      startedAt: 5_000 + index,
      endedAt: 5_001 + index,
    })),
  });
  const view = buildView({
    now: FIXED_NOW,
    sessionId: "s1",
    subagents: [noisy],
    fleet: [],
    board: [entry(1, "note", 1_100, "这条派活不能被切掉")],
    streamLimit: 50,
  });

  assert.ok(
    view.stream.some((item) => item.kind === "recruit"),
    "派活行被 slice(-limit) 切掉了",
  );
  assert.ok(
    view.stream.some((item) => item.kind === "board" && item.text.includes("不能被切掉")),
    "黑板记录被切掉了",
  );
  assert.ok(view.stream.length > 50, "保住结论后条数可以略超 limit，但不能把过程丢光");
});

test("同一毫秒：没有工具行时，答复与派活不被插队，且排序稳定", () => {
  /**
   * 只能经 buildView 验：排序规则 BY_TIME 是模块私有的（没导出），
   * 它的效果体现在产物 stream 的顺序上 —— 这也正是用户看到的东西。
   *
   * 这里刻意**不放工具行**：Director 的同毫秒思考行和它的答复是同一作者，
   * groupStream 会按 gapMs 把它们并进一组，组的顺序掩盖了行内顺序 ——
   * 那是并组规则的形状，不是排序规则。同毫秒的工具行 vs 答复先后，
   * 该由 by_time 自己的单测回答（它现在不导出，见板上的待办）。
   */
  const at = 9_000;
  const view = buildView({
    now: FIXED_NOW,
    sessionId: "s1",
    subagents: [subagent({ id: "coder", name: "Coder", startedAt: at })],
    fleet: [],
    board: [
      { ...entry(1, "task", at, "派活"), refs: ["assign:seat:coder"] },
      entry(2, "answer", at, "答复"),
    ],
  });
  const ids = view.stream.map((item) => item.id);
  assert.ok(ids.indexOf("recruit:coder") < ids.indexOf("board:1"), "派活应当排在首位");
  /* 顺序稳定：同一份输入连算两次必须逐位相同。 */
  const again = buildView({
    now: FIXED_NOW,
    sessionId: "s1",
    subagents: [subagent({ id: "coder", name: "Coder", startedAt: at })],
    fleet: [],
    board: [
      { ...entry(1, "task", at, "派活"), refs: ["assign:seat:coder"] },
      entry(2, "answer", at, "答复"),
    ],
  }).stream.map((item) => item.id);
  assert.deepEqual(again, ids);
});

test("落定正文由 settledText 接管：气泡撤掉后这一段不能从流水里消失", () => {
  const view = buildView({
    now: FIXED_NOW,
    sessionId: "s1",
    subagents: [],
    fleet: [],
    board: [],
    parentActivity: { settledText: { text: "已经改好两处，第三处等你定方向", at: FIXED_NOW } },
  });
  const row = view.stream.find((item) => item.id.startsWith("settled:"));
  assert.ok(row, "气泡撤掉后要有条目接住这段正文");
  assert.equal(row!.streaming, undefined, "它不是进行中，不能画成带光标的半截气泡");
  assert.equal(row!.text, "已经改好两处，第三处等你定方向");
  assert.equal(row!.authorId, view.agents[0]!.id, "作者必须是主 Agent");
});

test("半截气泡与终稿是同一段话时只留一条（同一段话不许在流里出现两遍）", () => {
  /* 要长过短句阈值（24 字）：短句不做包含判定 —— 一句「好的」会命中任何回答。 */
  const body = "设计原则已经清楚：rb-note 本来就该在第二行，因为外层已设 nowrap，而它是唯一的例外，需要单独处理。";
  const shared = {
    sessionId: "s",
    subagents: [],
    fleet: [],
    board: [],
    now: FIXED_NOW,
  };
  /* 场景：message_end 已留终稿，下一轮工具刚开、流式又推了同一段的开头。 */
  const dup = buildView({
    ...shared,
    parentActivity: { streaming: body.slice(0, 40), settledText: { text: body, at: FIXED_NOW } },
  });
  /* 只数「同一条作者 + 正文是这一段的前缀」的条目：工具行的 text 是命令名，
     用 includes 会把它们也数进去。 */
  const sameTalk = dup.stream.filter(
    (item) => item.streaming === true || item.id.startsWith("settled:"),
  );
  assert.equal(sameTalk.length, 1, "同一段话只能留一条");
  assert.ok(dup.stream.every((item) => !item.streaming), "留的是终稿，不是半截气泡");
  /* 反例：新的一段（不是终稿的前缀）照样要画出来，否则又开始闪烁。 */
  const fresh = buildView({
    ...shared,
    parentActivity: { streaming: "接下来我去改 CSS。", settledText: { text: body, at: FIXED_NOW } },
  });
  assert.ok(fresh.stream.some((item) => item.streaming), "新的一段不能被吞掉");
});

test("流式预览与终稿两边都缺开头（各自是末尾一段）时也要去重", () => {
  /* 真实形态：streaming 是 1200 字处下刀的尾巴，settled 是 tailOf 的另一份切片，
     两边都可能从句子中间开始 —— 上次只判「前缀 」漏的正是这一种。 */
  const long = "甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲甲乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙";
  const streamTail = long.slice(-1200);
  const settledTail = long.slice(-4000);
  const view = buildView({
    sessionId: "s",
    subagents: [],
    fleet: [],
    board: [],
    now: FIXED_NOW,
    parentActivity: { streaming: streamTail, settledText: { text: settledTail, at: FIXED_NOW } },
  });
  assert.equal(view.stream.filter((item) => item.streaming || item.id.startsWith("settled:")).length, 1, "同一段只留一条");
});

test("终稿中间有（已截断）标记时仍判为同一条", () => {
  const body = "先改 CSS，再补测试。";
  const view = buildView({
    sessionId: "s",
    subagents: [],
    fleet: [],
    board: [],
    now: FIXED_NOW,
    parentActivity: { streaming: body, settledText: { text: "（已截断）" + body, at: FIXED_NOW } },
  });
  assert.equal(view.stream.filter((item) => item.streaming || item.id.startsWith("settled:")).length, 1);
});

test("board 记录与终稿只留一条：两条都完整时留能点进去的那条", () => {
  /* 真实形态：一段回答既落了板（board 记录，带 refs / 证据），又留了一份 settledText，
     流水里于是出现两条完整的、各带一个「详情」的同文气泡。 */
  const body = "先说结论：这是设计缺陷，并非 bug。你看到的那一轮里，界面只显示了最终回复与工具计数，没有任何做到第几步的结构化进度。";
  const view = buildView({
    sessionId: "s",
    subagents: [],
    fleet: [],
    board: [
      {
        seq: 1,
        at: FIXED_NOW - 1000,
        kind: "answer",
        author: { id: "session:s", name: "Director", role: "parent" },
        text: body,
        refs: [],
      } as never,
    ],
    now: FIXED_NOW,
    parentActivity: { settledText: { text: body, at: FIXED_NOW } },
  });
  const talks = view.stream.filter((item) => item.streaming || item.id.startsWith("settled:"));
  assert.ok(view.stream.some((item) => item.kind === "board" && item.text === body), "board 记录在流里");
  console.log("DIAG ", JSON.stringify(view.stream.filter((i) => i.kind === "board").map((i) => ({ id: i.id, a: i.authorId, len: i.text.length, body: i.text }))));
  assert.equal(talks.length, 0, "黑板已有同文记录，终稿不该再占一条");
  assert.ok(view.stream.some((item) => item.kind === "board" && item.text === body), "保留的是 board 记录");
});

test("buildView 带上本协作场的账本快照，没账本就不带这个字段", () => {
  const pool = { cap: 400_000, spent: 100_000, reserved: 20_000, remaining: 280_000 };
  const withPool = buildView({ now: FIXED_NOW, sessionId: "s1", subagents: [], fleet: [], board: [], pool });
  assert.deepEqual(withPool.pool, pool);
  const without = buildView({ now: FIXED_NOW, sessionId: "s1", subagents: [], fleet: [], board: [] });
  assert.equal(without.pool, undefined);
});
