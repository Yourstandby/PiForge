/**
 * 契约护栏：工作区「源」的唯一真源表与采集器必须对齐。
 *
 * 钉的是那次现形的死分支：表里写着 .pi/session.lock，采集器从没 push 过它，
 * 于是那条文案永远不可能渲染 —— 而没有任何测试会因此变红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BEACON_RELATIVE,
  HEALTH_SOURCES,
  PLAN_RELATIVE,
  healthSourceOf,
  healthTextOf,
  isMissingAlarming,
} from "./health-sources.ts";
import { collectSessionHealth } from "./session-health.ts";

const source = readFileSync(new URL("./health-sources.ts", import.meta.url), "utf8");

test("表必须纯净：客户端组件也要 import 它", () => {
  assert.ok(!/node:fs|node:path|readFileSync/.test(source), "一旦引入 node:*，客户端组件就编不过了");
});

test("正文里不出现原始路径：路径只进 tooltip", () => {
  for (const spec of HEALTH_SOURCES) {
    assert.ok(!spec.missing.includes(spec.rel), spec.rel + " 的缺失文案把路径写进正文了");
    assert.ok(!spec.broken.includes(spec.rel), spec.rel + " 的坏掉文案把路径写进正文了");
  }
});

test("采集器产出的 rel 必须都在表里，反之表里的必须真的会被采集", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sources-"));
  const collected = collectSessionHealth({ cwd, pid: 100, now: Date.now(), env: {} });
  for (const rel of [...collected.issues, ...collected.idle]) {
    assert.ok(healthSourceOf(rel), rel + " 不在表里：它的文案会退化成一句中性话");
  }
  /* 反向：表里 missingLevel=idle 的项，全新工作区必须出现在 idle 里；
     否则就是「表里有一条永远不渲染的分支」，也就是这次要修的那个 bug。 */
  const expecting = HEALTH_SOURCES.filter((spec) => spec.missingLevel === "idle").map((spec) => spec.rel);
  assert.deepEqual([...collected.idle].sort(), [...expecting].sort());
});

test("缺失档只有 idle 能进 idle；issue 档不允许出现在全新工作区", () => {
  for (const spec of HEALTH_SOURCES) {
    assert.equal(isMissingAlarming(spec.rel), spec.missingLevel === "issue");
  }
  assert.ok(isMissingAlarming(PLAN_RELATIVE) === false && isMissingAlarming(BEACON_RELATIVE) === false);
});

test("查不到的人话要中性兜底，不能把路径甩进正文", () => {
  assert.equal(healthTextOf(".pi/nope", "missing"), "缺少一个运行期文件。");
  assert.equal(healthTextOf(".pi/nope", "broken"), "有个运行期文件读不出来。");
});
