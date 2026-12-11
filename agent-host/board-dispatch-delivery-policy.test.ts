import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import { getCollabBoard } from "./collab-board.ts";
import { dispatchSeatAgents, resetBoardDispatchForTest } from "./board-dispatch.ts";

/**
 * 这一组钉的是交付策略的两种失败形态：
 *
 *  1. 半声明（只给 deliveryMode 不给 mergeAuthority）—— 解析必然抛。抛在派发热路径上
 *     如果没人接，调用方的 .catch 一吞就变成「面板显示发送成功、子 agent 一个没起、
 *     黑板上什么都没有」。所以这里断言的不只是"不抛"，还有"板上留了痕"。
 *  2. 成对声明 —— 必须真的钉进子 agent 的 task 文本，否则 worker 看不到"做完算不算完"。
 */
const agentDir = mkdtempSync(join(tmpdir(), "pi-board-delivery-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const INDEX = ["lib/a.ts", "lib/b.ts", "components/Card.tsx", "package.json"];

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 7,
    at: 1_000,
    kind: "task",
    text: "@coder 实现 backpressure",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

function boardEntries(sessionId: string): BoardEntry[] {
  const page = getCollabBoard(agentDir, sessionId).read() as { entries?: BoardEntry[] };
  return page.entries ?? [];
}

test("半声明（只给 deliveryMode）：不抛，且在板上留一条「交付策略不合法」", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "s-half",
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    index: INDEX,
    deliveryMode: "local-only",
    spawn: async (input) => {
      spawned.push(input.name);
      return {};
    },
  });

  // 不抛、不 spawn：解析失败就不该有任何子 agent 起来。
  assert.deepEqual(started, []);
  assert.deepEqual(spawned, []);

  // 关键：失败必须在黑板上看得见，否则就是「假装派了」。
  const notes = boardEntries("s-half").filter((row) => row.kind === "note");
  const failure = notes.find((row) => row.text.includes("交付策略不合法"));
  assert.ok(failure, "黑板上应有一条带「交付策略不合法」的 note，实际：" + JSON.stringify(notes.map((n) => n.text)));
  assert.match(failure.text, /merge authority/);
});

test("成对给 local-only + human：策略钉进子 agent 的 task 文本", async () => {
  resetBoardDispatchForTest();
  const tasks: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "s-pair",
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    index: INDEX,
    deliveryMode: "local-only",
    mergeAuthority: "human",
    spawn: async (input) => {
      tasks.push(input.task);
      return {};
    },
  });

  assert.deepEqual(started, ["Coder"]);
  assert.equal(tasks.length, 1);
  // 人要能在任务正文里读到"先本地看看、合并要人点头"，而不是靠记忆。
  assert.match(tasks[0]!, /local-only/);
  assert.match(tasks[0]!, /human/);
  // 显式声明过，就不该再出现"未显式声明"的默认提示。
  assert.doesNotMatch(tasks[0]!, /未显式声明/);

  // 反过来也断言一次：这次没有失败留痕（失败路径不该被误触发）。
  const notes = boardEntries("s-pair").filter((row) => row.kind === "note");
  assert.equal(
    notes.some((row) => row.text.includes("交付策略不合法")),
    false,
    "成对声明不该产生失败 note，实际：" + JSON.stringify(notes.map((n) => n.text)),
  );
});
