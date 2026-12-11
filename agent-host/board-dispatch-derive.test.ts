import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import { getCollabBoard } from "./collab-board.ts";
import { resetBoardDispatchForTest, dispatchSeatAgents } from "./board-dispatch.ts";
import { deriveScopeMoves, mentionedPaths, scopeNeedsHuman } from "./change-scope.ts";
import { CHOICE_SELF_PICK, choicesFromRefs } from "../lib/collab/decision.ts";

/**
 * 「人只说了要什么、没说改哪里」时 Host 该怎么接。
 *
 * 这一组钉的是整条兜底链路：能推就把活派给能写代码的席位，推不动就先问人，
 * 而**不能**默默什么都不做（那正是「主 Agent 一个人干、四张席位卡永远空着」）。
 * 只测 resolveChangeScope 会漏掉真正的风险 —— 判断做对了但没接进派发路径。
 */
const agentDir = mkdtempSync(join(tmpdir(), "pi-board-derive-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const INDEX = [
  "agent-host/change-scope.ts",
  "lib/collab/dispatch.ts",
  "components/collab/Card.tsx",
  "docs/measurements/verify-trend.csv",
  "package.json",
  "README.md",
];

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 11,
    at: 1_000,
    kind: "note",
    text: "登录页报错了，修一下",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

function boardEntries(sessionId: string): BoardEntry[] {
  const page = getCollabBoard(agentDir, sessionId).read() as { entries?: BoardEntry[] };
  return page.entries ?? [];
}

function spawnInto(sink: string[]) {
  return async (input: { name: string }) => {
    sink.push(input.name);
    return {};
  };
}

test("推导只碰代码文件：状态文件/文档/依赖清单都不是候选", () => {
  const moves = deriveScopeMoves({ index: INDEX, seats: ["coder", "ui"], prefer: "agent-host/change-scope.ts 和 lib/collab/dispatch.ts" });
  assert.ok(moves);
  const files = moves.flatMap((move) => move.files);
  assert.equal(files.includes("docs/measurements/verify-trend.csv"), false, "写板镜像每次都在改，派过去必然撞车");
  assert.equal(files.includes("package.json"), false);
  assert.equal(files.includes("README.md"), false);
  for (const file of files) assert.match(file, /\.(?:ts|tsx)$/);
  /* 一席一文件、席位顺序即优先级：范围重叠就等于并行改同一个文件。 */
  assert.deepEqual(moves.map((move) => move.seat), ["coder", "ui"]);
  assert.equal(new Set(files).size, files.length);
});

test("一条候选都推不出来就返回 null（调用方退回旧行为）", () => {
  assert.equal(deriveScopeMoves({ index: ["package.json", "README.md"], seats: ["coder"] }), null);
  assert.equal(deriveScopeMoves({ index: [], seats: ["coder"] }), null);
  assert.equal(deriveScopeMoves({ index: INDEX, seats: [] }), null);
});

test("只有设计/选型问题，或候选全在热文件上，才值得反问人", () => {
  assert.equal(scopeNeedsHuman({ text: "这块要不要重写？", candidates: ["lib/a.ts"] }), true);
  assert.equal(scopeNeedsHuman({ text: "用 redis 还是 postgres", candidates: [] }), true);
  assert.equal(scopeNeedsHuman({ text: "登录页报错了，修一下", candidates: ["lib/a.ts"] }), false);
  assert.equal(scopeNeedsHuman({ text: "修一下", candidates: [] }), false);
  /* 候选全都撞热文件：先改哪个是人才能决定的事。 */
  assert.equal(scopeNeedsHuman({ text: "修一下", candidates: ["package.json"] }), true);
});

test("人写了路径、没写范围、也没点名：Host 按那个路径派给能写代码的席位", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "d-ok",
    entry: entry({ text: "修一下 agent-host/change-scope.ts 的热文件判定" }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: spawnInto(spawned),
  });
  assert.deepEqual(spawned, started);
  assert.ok(started.length >= 1, "推得出来就必须派，否则又退回主 Agent 自己干");
  for (const name of started) assert.ok(["Coder", "UI"].includes(name), "派给了不能改代码的席位：" + name);
});

test("问一句设计方案：不派活，先在板上反问人（kind=question 才会渲染成选项框）", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "d-ask",
    entry: entry({ text: "要不要把 lib/collab/dispatch.ts 重写成事件驱动？" }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: spawnInto(spawned),
  });
  assert.deepEqual(started, []);
  assert.deepEqual(spawned, [], "问人不该顺手起一个 Agent");
  const asked = boardEntries("d-ask").find((row) => row.kind === "question");
  assert.ok(asked, "推不动又没问，人只会看到一片安静");
  assert.match(asked!.text, /改动范围|改哪个/);
});

test("PIFORGE_AUTO_DELEGATE=0 一键关掉导流：回到「没人点名就不派」", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "d-off",
    entry: entry(),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    env: { PIFORGE_AUTO_DELEGATE: "0" },
    spawn: spawnInto(spawned),
  });
  assert.deepEqual(started, []);
  assert.deepEqual(spawned, []);
});

test("席位自己的产出不再触发导流：那是套娃", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  await dispatchSeatAgents({
    sessionId: "d-seat",
    entry: entry({ text: "回归通过", author: { id: "seat:qa", name: "QA", role: "subagent" } }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: spawnInto(spawned),
  });
  assert.deepEqual(spawned, []);
});

test("人回答了「要我改哪个文件？」：按编号派活到那个文件，且不再反问一次", async () => {
  resetBoardDispatchForTest();
  const sessionId = "d-pick";
  /* 先制造一次反问：设计题 → 推不动 → 挂 scope-pick 提问。 */
  await dispatchSeatAgents({
    sessionId,
    entry: entry({ seq: 31, text: "要不要把 lib/collab/dispatch.ts 重写成事件驱动？", attachments: [{ kind: "file", path: "lib/collab/dispatch.ts" }] as never }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: async () => ({}),
  });
  const ask = boardEntries(sessionId).find((row) => (row.refs ?? []).includes("scope-pick"));
  assert.ok(ask, "反问必须先落板，否则人的回答无处可对");
  /* 选项与 refs 同序：第 N 个 candidate 就是第 N 条编号。 */
  const files = (ask!.refs ?? [])
    .filter((ref) => ref.startsWith("candidate:"))
    .map((ref) => ref.slice("candidate:".length));
  assert.ok(files.length >= 1);

  const spawned: string[] = [];
  const tasks: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId,
    entry: entry({ seq: 32, text: "1", author: { id: "user:local", name: "You", role: "user" } }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: async (input) => {
      spawned.push(input.name);
      tasks.push(input.task);
      return {};
    },
  });
  assert.deepEqual(started, spawned);
  assert.ok(started.length >= 1, "选了文件就必须派，否则按钮等于没接线");
  assert.match(tasks[0]!, new RegExp(files[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "任务书里必须带上选定的文件");
  /* 不能再挂第二条反问：人已经回答了。 */
  const asks = boardEntries(sessionId).filter((row) => (row.refs ?? []).includes("scope-pick"));
  assert.equal(asks.length, 1, "同一件事只能问一次");
});

test("人回答后不再反问：回了「你自己找」就按已验证过的范围派活", async () => {
  resetBoardDispatchForTest();
  const sessionId = "d-self";
  await dispatchSeatAgents({
    sessionId,
    entry: entry({ seq: 41, text: "要不要把 agent-host/change-scope.ts 重写？", attachments: [{ kind: "file", path: "agent-host/change-scope.ts" }] as never }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: async () => ({}),
  });
  const spawned: string[] = [];
  const tasks: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId,
    entry: entry({ seq: 42, text: "你自己找", author: { id: "user:local", name: "You", role: "user" } }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    spawn: async (input) => {
      spawned.push(input.name);
      tasks.push(input.task);
      return {};
    },
  });
  assert.deepEqual(started, spawned);
  assert.ok(started.length >= 1, "给了许可就该自己挑，别再问第二遍");
  /* 「你自己找」不像编号那样带文件：范围线可以是一句说明，但必须**派**出去。 */
  assert.match(tasks[0]!, /改动范围/);
});

test("板上没有反问时，人写个编号不会被劫持成派活", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  await dispatchSeatAgents({
    sessionId: "d-nopick",
    entry: entry({ seq: 51, text: "2", author: { id: "user:local", name: "You", role: "user" } }),
    cwd: "/repo",
    index: INDEX,
    queue: null,
    env: { PIFORGE_AUTO_DELEGATE: "0" },
    spawn: spawnInto(spawned),
  });
  assert.deepEqual(spawned, []);
});

test("文件名单选项由 refs 还原，路径原样不经过 label 清洗", () => {
  const choices = choicesFromRefs(["candidate:lib/a.ts", "candidate:agent-host/big-name.ts"]);
  assert.deepEqual(choices.map((choice) => choice.file ?? null), ["lib/a.ts", "agent-host/big-name.ts", null]);
  assert.equal(choices.at(-1)!.label, CHOICE_SELF_PICK);
});


test("人原话里写了路径：推导优先派那个文件（而不是浅层短名）", () => {
  const deep = "agent-host/very/deep/nested/VeryLongModuleName.ts";
  const shallow = "lib/a.ts";
  const moves = deriveScopeMoves({
    index: [shallow, deep, "lib/b.ts"],
    seats: ["coder"],
    prefer: "把 " + deep + " 里的热文件判定改一下",
  });
  assert.ok(moves);
  assert.deepEqual(moves[0]!.files, [deep]);
});

test("提到的路径撞热文件时不抢位，也不再发明别的范围", () => {
  const moves = deriveScopeMoves({
    index: ["package.json", "lib/a.ts", "lib/b.ts"],
    seats: ["coder"],
    prefer: "改一下 package.json",
  });
  assert.equal(moves, null, "热文件不能派；剩下的文件也不是人写的，不能顶上去");
  const cold = deriveScopeMoves({ index: ["package.json", "lib/a.ts"], seats: ["coder"], prefer: "先改 lib/a.ts，package.json 等会儿" });
  assert.deepEqual(cold?.flatMap((move) => move.files), ["lib/a.ts"]);
});

test("mentionedPaths 只认索引里真有的路径，后缀式写法也算", () => {
  const index = ["agent-host/change-scope.ts", "lib/collab/dispatch.ts"];
  assert.deepEqual(mentionedPaths("改 change-scope.ts 的判定", index), ["agent-host/change-scope.ts"]);
  assert.deepEqual(mentionedPaths("lib/collab/dispatch.ts 这里", index), ["lib/collab/dispatch.ts"]);
  assert.deepEqual(mentionedPaths("改一下登录页", index), []);
});

test("没人指出任何路径时 derive 不发明范围（截图的错：贴的图被当成要改的文件）", () => {
  const moves = deriveScopeMoves({
    index: [".pi/attachments/mxe39tcc-image.jpg", "lib/a.ts", "lib/b.ts"],
    seats: ["coder"],
    prefer: "帮我看看这套 UI 的层级",
  });
  assert.equal(moves, null, "文件索引只用来展开人写的范围，不用来发明范围");
  /* 正文里真写了路径才产出候选。 */
  const picked = deriveScopeMoves({ index: ["lib/a.ts", "lib/b.ts"], seats: ["coder"], prefer: "改 lib/b.ts 的判定" });
  assert.deepEqual(picked?.flatMap((move) => move.files), ["lib/b.ts"]);
});
