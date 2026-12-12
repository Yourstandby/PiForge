import test from "node:test";
import assert from "node:assert/strict";
import { createSeatQueue, type SeatJob } from "./seat-queue.ts";

function job(task: string, over: Partial<SeatJob> = {}): SeatJob {
  return { sessionId: "s1", seat: "coder", task, files: ["lib/a.ts"], ...over };
}

test("串行：同一 checkout 上永远只有一个 writer 在动", async () => {
  const trace: string[] = [];
  const queue = createSeatQueue({
    run: async (item) => {
      trace.push("start:" + item.task);
      await new Promise((resolve) => setTimeout(resolve, 10));
      trace.push("end:" + item.task);
    },
  });
  queue.enqueue(job("a"));
  queue.enqueue(job("b"));
  await queue.drain();
  assert.deepEqual(trace, ["start:a", "end:a", "start:b", "end:b"]);
  assert.equal(queue.pending(), 0);
  assert.equal(queue.running(), false);
});

test("drop：只撤还在排队的那几单，撤掉的话之后能再入队", async () => {
  const trace: string[] = [];
  const queue = createSeatQueue({
    run: async (item) => {
      trace.push(item.task);
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
  });
  queue.enqueue(job("keep", { seat: "coder" }));
  queue.enqueue(job("drop-me", { seat: "ui" }));
  /* 第一个已经在跑（被 pump 取走，不在 jobs 里），所以这里只剩那一单可撤。 */
  assert.equal(queue.drop((item) => item.seat === "ui"), 1);
  assert.equal(queue.pending(), 0);
  await queue.drain();
  assert.deepEqual(trace, ["keep"]);
  /* seen 也要清：撤掉的那句话是「不再做」，不是「做过了」。 */
  assert.equal(queue.enqueue(job("drop-me", { seat: "ui" })), "accepted");
  await queue.drain();
  assert.deepEqual(trace, ["keep", "drop-me"]);
});

test("同一句话重复入队只跑一次", async () => {
  let runs = 0;
  const queue = createSeatQueue({ run: async () => { runs += 1; } });
  assert.equal(queue.enqueue(job("same")), "accepted");
  const duplicate = queue.enqueue(job("same"));
  assert.equal(duplicate, "duplicate");
  await queue.drain();
  assert.equal(runs, 1);
});

test("跑完之后同一句话可以再来一次（新的一轮不算重复）", async () => {
  let runs = 0;
  const queue = createSeatQueue({ run: async () => { runs += 1; } });
  queue.enqueue(job("again"));
  await queue.drain();
  assert.equal(queue.enqueue(job("again")), "accepted");
  await queue.drain();
  assert.equal(runs, 2);
});

test("超时只记 stalled，不偷偷并开下一单", async () => {
  const stalls: string[] = [];
  const trace: string[] = [];
  const queue = createSeatQueue({
    timeoutMs: 5,
    onStall: (item) => stalls.push(item.task),
    run: async (item) => {
      trace.push("start:" + item.task);
      await new Promise((resolve) => setTimeout(resolve, item.task === "slow" ? 25 : 1));
      trace.push("end:" + item.task);
    },
  });
  queue.enqueue(job("slow"));
  queue.enqueue(job("next"));
  await queue.drain();
  assert.deepEqual(stalls, ["slow"]);
  assert.deepEqual(trace, ["start:slow", "end:slow", "start:next", "end:next"]);
});

test("关掉之后不再接活（协作 lane 结束）", async () => {
  const queue = createSeatQueue({ run: async () => undefined });
  queue.close();
  assert.equal(queue.enqueue(job("late")), "closed");
  await queue.drain();
});

test("跑挂了也要把队列推下去，不能卡死", async () => {
  const trace: string[] = [];
  const queue = createSeatQueue({
    run: async (item) => {
      trace.push(item.task);
      if (item.task === "boom") throw new Error("坏了");
    },
  });
  queue.enqueue(job("boom"));
  queue.enqueue(job("after"));
  await queue.drain();
  assert.deepEqual(trace, ["boom", "after"]);
});
