import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import { getCollabBoard } from "./collab-board.ts";
import { resetBoardDispatchForTest, dispatchSeatAgents } from "./board-dispatch.ts";
import { deriveScopeMoves, scopeNeedsHuman } from "./change-scope.ts";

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
  const moves = deriveScopeMoves({ index: INDEX, seats: ["coder", "ui"] });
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

test("人写了话、没写范围、也没点名：Host 推导后派给能写代码的席位", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "d-ok",
    entry: entry(),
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
    entry: entry({ text: "这一层要不要重写成事件驱动？" }),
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
