/** 计划步骤条：3/6 · 当前步，以及「停在这一步」的判定。 */
import test from "node:test";
import assert from "node:assert/strict";

import { PLAN_STALL_MS, planStrip } from "./plan-strip.ts";
import type { PlanProgress } from "../plan-progress.ts";

function plan(steps: { title: string; status: "pending" | "active" | "done" | "dropped" }[]): PlanProgress {
  const done = steps.filter((s) => s.status === "done").length;
  const dropped = steps.filter((s) => s.status === "dropped").length;
  const active = steps.findIndex((s) => s.status === "active");
  const pending = steps.findIndex((s) => s.status === "pending");
  return { steps, done, dropped, total: steps.length, activeIndex: active >= 0 ? active : pending };
}

test("没有计划就不画：空计划不该长出一条 0/0", () => {
  assert.equal(planStrip(null, { agentRunning: false }), null);
  assert.equal(planStrip(plan([]), { agentRunning: false }), null);
});

test("当前进度：done 与 dropped 都算收尾，当前步取 active 的标题", () => {
  const strip = planStrip(
    plan([
      { title: "读现有实现", status: "done" },
      { title: "拆纯判定层", status: "done" },
      { title: "接入进度条", status: "active" },
      { title: "跑测试", status: "pending" },
      { title: "不再需要", status: "dropped" },
    ]),
    { agentRunning: true },
  );
  assert.equal(strip?.total, 5);
  assert.equal(strip?.settled, 3, "dropped 也是收尾：它不该让进度条永远停在 4/5");
  assert.equal(strip?.current, "接入进度条");
  assert.equal(strip?.stalled, false);
});

test("停在这一步：没人跑且静默超过阈值才标，跑着不算", () => {
  const steps = plan([{ title: "接入进度条", status: "active" }]);
  assert.equal(planStrip(steps, { agentRunning: true, quietMs: 10 * 60_000 })?.stalled, false, "在跑就不是停");
  assert.equal(planStrip(steps, { agentRunning: false, quietMs: 1_000 })?.stalled, false, "刚停一下不算");
  assert.equal(planStrip(steps, { agentRunning: false, quietMs: PLAN_STALL_MS })?.stalled, true);
});

test("全部收尾时没有当前步：不再指着某一行为「正在做」", () => {
  const strip = planStrip(plan([{ title: "a", status: "done" }, { title: "b", status: "done" }]), {
    agentRunning: false,
  });
  assert.equal(strip?.settled, 2);
  assert.equal(strip?.current, null);
  assert.equal(strip?.stalled, false, "全收尾不该标成停在某一步");
});
