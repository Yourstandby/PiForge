/** 协作页的计划进度：从 Host 推来的 activity 折叠（纯函数）。 */
import test from "node:test";
import assert from "node:assert/strict";

import { planFromActivity } from "./plan-activity.ts";

test("没有 plan 调用就没有计划", () => {
  assert.equal(planFromActivity(undefined), null);
  assert.equal(planFromActivity([]), null);
  assert.equal(planFromActivity([{ name: "bash", args: { command: "ls" } }]), null);
});

test("按时间序折叠：先全量计划，再逐步 update", () => {
  const progress = planFromActivity([
    { name: "plan", args: { steps: [{ title: "读代码", status: "active" }, { title: "改代码" }] } },
    { name: "plan", args: { update: { index: 0, status: "done" } } },
    { name: "plan", args: { update: { index: 1, status: "active" } } },
  ]);
  assert.equal(progress?.total, 2);
  assert.equal(progress?.done, 1);
  assert.equal(progress?.activeIndex, 1);
  assert.equal(progress?.steps[1]?.title, "改代码");
});
