import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorTurnAnswer } from "./board-mirror.ts";
import { collabBoardPath, getCollabBoard, resetCollabBoardsForTest, setCollabBoardRootForTest } from "./collab-board.ts";
import { bindBoardScope } from "./board-scope.ts";

const agentDir = "/tmp/agent";
const SID = "session-mirror-1";

function withBoard(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "board-mirror-"));
  setCollabBoardRootForTest(root);
  resetCollabBoardsForTest();
  try {
    run(root);
  } finally {
    setCollabBoardRootForTest(null);
    resetCollabBoardsForTest();
    rmSync(root, { recursive: true, force: true });
  }
}

test("回答没人写板时：Host 兜底写一条 answer，refs 指向上一条", () => {
  withBoard(() => {
    const board = getCollabBoard(agentDir, SID);
    /* 黑板文件是第一次写入才落地的（getCollabBoard 只建内存实例）。 */
    assert.equal(existsSync(collabBoardPath(agentDir, SID)), false);
    const asked = board.post({
      author: { id: "user:local", name: "You", role: "user" },
      kind: "note",
      text: "为什么要镜",
    });
    const outcome = mirrorTurnAnswer({
      sessionId: SID,
      turnStartedAt: Date.now() - 1000,
      assistantText: "因为覆盖全且零 token",
      agentDir,
    });
    assert.equal(outcome, "posted");
    const tail = board.read({ limit: 5 }).entries;
    const answer = tail[tail.length - 1]!;
    assert.equal(answer.kind, "answer");
    assert.equal(answer.text, "因为覆盖全且零 token");
    assert.deepEqual(answer.refs, ["#" + asked.seq]);
    assert.equal(answer.author.role, "parent");
  });
});

test("这一轮已经自己写过 answer 就不再镜像（防重复）", () => {
  withBoard(() => {
    const board = getCollabBoard(agentDir, SID);
    const turnStartedAt = Date.now();
    board.post({
      author: { id: "agent-x", name: "主 Agent", role: "parent" },
      kind: "answer",
      text: "模型自己写的",
    });
    const outcome = mirrorTurnAnswer({
      sessionId: SID,
      turnStartedAt,
      assistantText: "同一轮的最终回答",
      agentDir,
    });
    assert.equal(outcome, "skipped-already-answered");
    assert.equal(board.read({ limit: 5 }).entries.length, 1);
  });
});

test("回答只是一个「已回帖 #N」指针：不再写第二条 answer", () => {
  withBoard(() => {
    const board = getCollabBoard(agentDir, SID);
    const asked = board.post({
      author: { id: "user:local", name: "You", role: "user" },
      kind: "note",
      text: "为什么重复？",
    });
    board.post({
      author: { id: "agent-x", name: "Director", role: "subagent" },
      kind: "answer",
      text: "重复来自 Host 镜像。",
    });
    const outcome = mirrorTurnAnswer({
      sessionId: SID,
      turnStartedAt: Date.now() + 60_000,
      assistantText: "已回帖 #" + (asked.seq + 1),
      agentDir,
    });
    assert.equal(outcome, "skipped-pointer");
    assert.equal(board.read({ limit: 5 }).entries.length, 2);
  });
});

test("摘要与板上那条 answer 同源时不再追加", () => {
  withBoard(() => {
    const board = getCollabBoard(agentDir, SID);
    board.post({
      author: { id: "user:local", name: "You", role: "user" },
      kind: "note",
      text: "能自己改代码吗？",
    });
    board.post({
      author: { id: "agent-x", name: "Director", role: "subagent" },
      kind: "answer",
      text: "能，我有 read/edit/write/bash。",
      summary: "能改，但本轮不许动手",
    });
    /* 子 Agent 回帖时刻早于 turnStartedAt：模型把同一句摘要又当本轮回答吐出来。 */
    const outcome = mirrorTurnAnswer({
      sessionId: SID,
      turnStartedAt: Date.now() + 60_000,
      assistantText: "能改，但本轮不许动手",
      agentDir,
    });
    assert.equal(outcome, "skipped-already-answered");
    assert.equal(board.read({ limit: 5 }).entries.length, 2);
  });
});

test("会话从没用过黑板就不创建文件", () => {
  withBoard(() => {
    const outcome = mirrorTurnAnswer({
      sessionId: "never-used-board",
      turnStartedAt: Date.now(),
      assistantText: "hello",
      agentDir,
    });
    assert.equal(outcome, "skipped-no-board");
    assert.equal(existsSync(collabBoardPath(agentDir, "never-used-board")), false);
  });
});

test("空回答不写板", () => {
  withBoard(() => {
    getCollabBoard(agentDir, SID);
    const outcome = mirrorTurnAnswer({
      sessionId: SID,
      turnStartedAt: Date.now(),
      assistantText: "   ",
      agentDir,
    });
    assert.equal(outcome, "skipped-empty");
    assert.equal(getCollabBoard(agentDir, SID).read({ limit: 5 }).entries.length, 0);
  });
});

test("板上已有同一段话时不再镜像（时间戳早于本轮也算）", () => {
  withBoard(() => {
    const board = getCollabBoard(agentDir, SID);
    board.post({
      author: { id: "user:local", name: "You", role: "user" },
      kind: "note",
      text: "现在主 Agent 有多少上下文？",
    });
    /* 子 Agent 自己先回了一帖，时间点早于 Host 收尾计算的 turnStartedAt，
       只比时间戳会判不出重复 —— 那正是同一条回答出现两遍的原因。 */
    board.post({
      author: { id: "agent:child", name: "Director", role: "subagent" },
      kind: "answer",
      text: "我看不到主 Agent 的上下文用量：这个用量属于主 Agent 自己的会话预算。",
      summary: "看不到用量",
    });
    const outcome = mirrorTurnAnswer({
      sessionId: SID,
      turnStartedAt: Date.now() + 60_000,
      assistantText: "我看不到主 Agent 的上下文用量:这个用量属于主 Agent 自己的会话预算。",
      agentDir,
    });
    assert.equal(outcome, "skipped-already-answered");
    assert.equal(board.read({ limit: 5 }).entries.length, 2);
  });
});

test("子 Agent 的回答以子 Agent 的身份镜像到父板", () => {
  withBoard(() => {
    const parentBoard = getCollabBoard(agentDir, "parent-session");
    /* 黑板文件只在第一次写入时落地：先有父会话的记录，才有"该不该镜像"的问题。 */
    parentBoard.post({
      author: { id: "user:local", name: "You", role: "user" },
      kind: "note",
      text: "拆两半并行",
    });
    bindBoardScope("child-session", { root: "parent-session", role: "subagent", name: "Coder" });
    const outcome = mirrorTurnAnswer({
      sessionId: "child-session",
      turnStartedAt: Date.now() - 1000,
      assistantText: "改完了 lib/a.ts",
      agentDir,
    });
    assert.equal(outcome, "posted");
    const entries = parentBoard.read({ limit: 5 }).entries;
    assert.equal(entries.length, 2);
    assert.equal(entries[1]!.author.name, "Coder");
    assert.equal(entries[1]!.author.role, "subagent");
  });
});
