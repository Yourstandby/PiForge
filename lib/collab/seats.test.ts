import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "@contract/domains/board";
import { buildView } from "./model.ts";
import { SESSION_SEAT_NAME, displayName, seatLabel, sessionTag } from "./seats.ts";

const agent = (over: Partial<{ name: string; seat: "parent" | "subagent" | "fleet"; sessionLabel?: string; sessionId: string }>) => ({
  name: "x", seat: "subagent" as const, now: 1_000_000, sessionId: "s1", ...over,
});

test("主 Agent 恒为 Director：有没有会话标题都一样", () => {
  for (const title of ["重构鉴权", "", undefined]) {
    const view = buildView({ now: 1_000_000, sessionId: "s1", sessionTitle: title, subagents: [], fleet: [], board: [] });
    assert.equal(view.agents[0]!.name, SESSION_SEAT_NAME, "标题=" + String(title));
  }
});

test("席位名不随对话变：默认席位的名字来自席位表", () => {
  // team: true 才会生成默认席位卡（不进流、只占位）。
  const view = buildView({ now: 1_000_000, sessionId: "s1", sessionTitle: "随便什么", subagents: [], fleet: [], board: [], team: true });
  const names = view.agents.map((a) => a.name);
  for (const seat of ["Coder", "UI", "QA", "Ops"]) assert.ok(names.includes(seat), seat + " 不在 " + names.join(","));
});

test("会话身份放 sessionLabel：有标题用标题，没有用 id 前 8 位", () => {
  const a = buildView({ now: 1_000_000, sessionId: "abcdefgh-1234", sessionTitle: "重构鉴权", subagents: [], fleet: [], board: [] });
  assert.equal(a.agents[0]!.sessionLabel, "重构鉴权");
  const b = buildView({ now: 1_000_000, sessionId: "abcdefgh-1234", subagents: [], fleet: [], board: [] });
  assert.equal(b.agents[0]!.sessionLabel, "abcdefgh");
});

test("sessionTag：标题截到 12 字，没标题退回 id 前 4 位", () => {
  assert.equal(sessionTag("重构鉴权"), "重构鉴权");
  assert.equal(sessionTag("一个特别特别长的会话标题超过十二个字"), "一个特别特别长的会话标题…");
  assert.equal(sessionTag("", "abcdefgh"), "abcd");
  assert.equal(sessionTag(null, null), "");
});

test("displayName：单会话视图只给固定名，要区分时才拼会话标签", () => {
  const parent = agent({ name: "Director", seat: "parent", sessionLabel: "重构鉴权" });
  assert.equal(displayName(parent), "Director");
  assert.equal(displayName(parent, { scoped: true }), "Director · 重构鉴权");
  const sub = agent({ name: "Coder", sessionLabel: "重构鉴权" });
  assert.equal(seatLabel(sub), "Coder");
  assert.equal(displayName(sub, { scoped: true }), "Coder · 重构鉴权");
});

test("黑板记录里主 Agent 的作者名是会话 id 时，归一成 Director", () => {
  const blackboard: BoardEntry[] = [
    { seq: 1, at: 10, kind: "note", text: "汇报", author: { id: "s1", name: "01a24b7e-0ff8-769c", role: "parent" } },
    { seq: 2, at: 20, kind: "note", text: "子任务", author: { id: "a1", name: "Coder", role: "subagent" } },
  ];
  const view = buildView({ now: 1_000_000, sessionId: "s1", sessionTitle: "重构鉴权", subagents: [], fleet: [], board: blackboard });
  const board = view.stream.filter((item) => item.kind === "board");
  assert.equal(board[0]!.authorName, "Director");
  assert.equal(board[1]!.authorName, "Coder");
});
