import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import type { PlanProgress } from "../plan-progress.ts";
import { needsPlanEvent, planEventRefs, readPlanEvents } from "./plan-events.ts";

const author = { id: "main", name: "Director", role: "parent" as const };

function plan(statuses: Array<"pending" | "active" | "done" | "dropped">): PlanProgress {
  const steps = statuses.map((status, index) => ({ title: "step " + index, status }));
  const active = statuses.findIndex((status) => status === "active");
  const pending = statuses.findIndex((status) => status === "pending");
  return {
    steps,
    done: statuses.filter((status) => status === "done").length,
    dropped: statuses.filter((status) => status === "dropped").length,
    total: statuses.length,
    activeIndex: active >= 0 ? active : pending,
  };
}

function entry(seq: number, refs: string[]): BoardEntry {
  return { seq, at: seq, author, kind: "task", text: "plan", refs };
}

test("从无到有 → 发 open", () => {
  assert.equal(needsPlanEvent(null, plan(["pending", "pending"])), "open");
});

test("每一步 update 都不发事件（否则时间线被刷屏）", () => {
  const before = plan(["pending", "pending"]);
  assert.equal(needsPlanEvent(before, plan(["active", "pending"])), null);
  assert.equal(needsPlanEvent(before, plan(["done", "active"])), null);
});

test("全部进终态 → 发一次 settled，且只发一次", () => {
  const open = plan(["done", "active"]);
  const settled = plan(["done", "done"]);
  assert.equal(needsPlanEvent(open, settled), "settled");
  assert.equal(needsPlanEvent(settled, settled), null);
});

test("dropped 也算终态：显式收尾要能收得住", () => {
  assert.equal(needsPlanEvent(plan(["done", "pending"]), plan(["done", "dropped"])), "settled");
});

test("空计划落到终态只发 settled，不发 open", () => {
  assert.equal(needsPlanEvent(null, plan(["dropped"])), "settled");
  assert.equal(needsPlanEvent(null, plan([])), null);
});

test("同一份计划重传不重复发", () => {
  const open = plan(["pending", "pending"]);
  assert.equal(needsPlanEvent(open, plan(["pending", "pending"])), null);
});

test("锚点形状：两种事件都带步数", () => {
  assert.deepEqual(planEventRefs("open", 3), ["plan:open", "steps:3"]);
  assert.deepEqual(planEventRefs("settled", 3), ["plan:settled", "steps:3"]);
});

test("折叠：数出开/收次数与最后步数", () => {
  const events = readPlanEvents([
    entry(1, ["plan:open", "steps:2"]),
    entry(2, ["plan:settled", "steps:2"]),
    entry(3, ["plan:open", "steps:5"]),
    entry(4, ["task:cli"]),
  ]);
  assert.deepEqual(events, { opened: 2, settled: 1, lastSteps: 5, lastSeq: 3 });
});

test("折叠：坏锚点忽略，不炸", () => {
  const events = readPlanEvents([entry(1, ["plan:open", "steps:abc"])]);
  assert.equal(events.opened, 1);
  assert.equal(events.lastSteps, null);
});
