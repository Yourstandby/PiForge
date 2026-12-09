import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import { closeSeatQueue, dispatchSeatAgents, resetBoardDispatchForTest, seatQueueFor } from "./board-dispatch.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-board-default-queue-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const INDEX = ["lib/a.ts"];

function entry(seq = 1): BoardEntry {
  return {
    seq,
    at: 1_000,
    kind: "task",
    text: "@coder 改解析",
    author: { id: "user:local", name: "You", role: "user" },
    /* 任务文案带 seq：队列按 (sessionId, seat, task) 去重，同一句话重复入队只跑一次，
       这是队列的正确行为，不是这条用例要考的东西。 */
    assign: [{ seat: "Coder", task: "改解析 " + seq, files: ["lib/a.ts"] }],
  };
}

test("不注入 queue 也走常驻队列：接线之前队列从没在运行时生效过", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "d1",
    entry: entry(),
    cwd: "/repo",
    index: INDEX,
    spawn: async (input) => {
      spawned.push(input.name);
      return {};
    },
  });
  assert.deepEqual(started, ["Coder"], "入队即已安排");
  const queue = seatQueueFor("d1");
  assert.ok(queue, "默认就该有一条常驻队列");
  await queue!.drain();
  assert.deepEqual(spawned, ["Coder"], "整条链路上只跑了一次——入队没有额外复制一份");
});

test("同一会话第二次派活复用同一条队列（不是每次新建）", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const spawn = async (input: { name: string }) => {
    spawned.push(input.name);
    return {};
  };
  await dispatchSeatAgents({ sessionId: "d2", entry: entry(1), cwd: "/repo", index: INDEX, spawn });
  const first = seatQueueFor("d2");
  await dispatchSeatAgents({ sessionId: "d2", entry: entry(2), cwd: "/repo", index: INDEX, spawn });
  assert.equal(seatQueueFor("d2"), first);
  await seatQueueFor("d2")!.drain();
  assert.equal(spawned.length, 2);
});

test("退出协作后关队列：不再给已结束的会话攒活", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const spawn = async (input: { name: string }) => {
    spawned.push(input.name);
    return {};
  };
  await dispatchSeatAgents({ sessionId: "d3", entry: entry(1), cwd: "/repo", index: INDEX, spawn });
  closeSeatQueue("d3");
  assert.equal(seatQueueFor("d3"), undefined);
  const started = await dispatchSeatAgents({ sessionId: "d3", entry: entry(2), cwd: "/repo", index: INDEX, spawn });
  /* 关掉之后会重新建一条新队列：新会话轮次不该被旧状态挡住。 */
  assert.deepEqual(started, ["Coder"]);
  await seatQueueFor("d3")!.drain();
  assert.equal(spawned.length, 2);
});
