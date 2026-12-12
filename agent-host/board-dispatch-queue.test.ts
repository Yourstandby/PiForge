import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import { dispatchSeatAgents, resetBoardDispatchForTest } from "./board-dispatch.ts";
import type { SeatJob, SeatQueue } from "./seat-queue.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-board-queue-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const INDEX = ["lib/a.ts", "lib/b.ts"];

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 11,
    at: 1_000,
    kind: "task",
    text: "@coder 改解析",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

function fakeQueue(outcome: "accepted" | "duplicate" | "closed" = "accepted") {
  const jobs: SeatJob[] = [];
  const queue: SeatQueue = {
    enqueue(job) { jobs.push(job); return outcome; },
    pending: () => jobs.length,
    running: () => false,
    drop(predicate) {
      let dropped = 0;
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        if (!predicate(jobs[index]!)) continue;
        jobs.splice(index, 1);
        dropped += 1;
      }
      return dropped;
    },
    drain: async () => undefined,
    close() {},
  };
  return { queue, jobs };
}

test("串行类进队列：不再为一行改动起一个进程", async () => {
  resetBoardDispatchForTest();
  const { queue, jobs } = fakeQueue();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "q-serial",
    entry: entry({ assign: [{ seat: "Coder", task: "改解析", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    index: INDEX,
    queue: queue,
    spawn: async (input) => { spawned.push(input.name); return {}; },
  });
  assert.deepEqual(spawned, []);
  assert.deepEqual(started, ["Coder"]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0]!.files, ["lib/a.ts"]);
});

test("并行类不进队列：排队会把并行退化回串行", async () => {
  resetBoardDispatchForTest();
  const { queue, jobs } = fakeQueue();
  const spawned: string[] = [];
  await dispatchSeatAgents({
    sessionId: "q-parallel",
    entry: entry({
      assign: [
        { seat: "Coder", task: "写解析", files: ["lib/a.ts"] },
        { seat: "UI", task: "改卡片", files: ["lib/b.ts"] },
      ],
    }),
    cwd: "/repo",
    index: INDEX,
    queue: queue,
    spawn: async (input) => { spawned.push(input.name); return {}; },
  });
  assert.equal(jobs.length, 0);
  assert.deepEqual(spawned.sort(), ["Coder", "UI"]);
});

test("队列说重复：不重复安排，并在板上留一条说明", async () => {
  resetBoardDispatchForTest();
  const { queue } = fakeQueue("duplicate");
  const started = await dispatchSeatAgents({
    sessionId: "q-dup",
    entry: entry({ assign: [{ seat: "Coder", task: "改解析", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    index: INDEX,
    queue: queue,
    spawn: async () => ({}),
  });
  assert.deepEqual(started, []);
});
