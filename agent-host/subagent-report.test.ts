import test from "node:test";
import assert from "node:assert/strict";
import { evidenceGapNotice, evidenceGapsOf, parseSubagentReport } from "./subagent-report.ts";

/**
 * 报告解析的三种形态：契约形状、格式漂移、带验证落款。
 * 远端输出是不可信输入，所以每一条都要证明「解析不出来时不猜」。
 */

test("剥掉 runner 前缀与 Verification 落款，取出结论、改动与下一步", () => {
  const report = parseSubagentReport(
    'Sub-agent "fabric-x" completed.\n' +
      '{"status":"success","conclusion":"补好了","key_changes":["a.ts:1 — 加引号"],"patch":"","error_trace":null,"next_steps":"跑测试"}' +
      "\nVerification: UNVERIFIED — 没跑测试。",
  );
  assert.equal(report.verdict, "success");
  assert.equal(report.conclusion, "补好了");
  assert.deepEqual(report.keyChanges, ["a.ts:1 — 加引号"]);
  assert.equal(report.nextSteps, "跑测试");
  assert.equal(report.verified, false);
  // 原文留着：解析只是把结论摆到前面，真相仍然可查。
  assert.match(report.raw, /fabric-x/);
});

test("格式漂移就退回原文，不猜结论", () => {
  const report = parseSubagentReport("我改好了，但没说是不是成功");
  assert.equal(report.verdict, null);
  assert.deepEqual(report.keyChanges, []);
  assert.match(report.conclusion, /我改好了/);
});

test("落款写成 verified 时是真·已验证", () => {
  const report = parseSubagentReport('{"status":"success","conclusion":"ok"}\nVerification: verified (tests pass).');
  assert.equal(report.verified, true);
});

test("status 不认识时 verdict 为 null，其余字段仍然照取", () => {
  const report = parseSubagentReport('{"status":"weird","conclusion":"说不好","key_changes":[]}');
  assert.equal(report.verdict, null);
  assert.equal(report.conclusion, "说不好");
  assert.equal(report.verified, null);
});

/**
 * 父 Agent 拿不到子 Agent 的思维链，能依赖的只有报告自带的可复现依据。
 * 所以这两个字段的解析和「缺口提示」都要单独证明：缺证据时必须让父看见。
 */
test("evidence / ruled_out 按契约解析，字段齐全时没有缺口提示", () => {
  const report = parseSubagentReport(
    '{"status":"success","conclusion":"补好了","key_changes":["a.ts:1 — 加引号"],' +
      '"evidence":["a.ts:1 — 引号已闭合","npm test — 12 passing"],' +
      '"ruled_out":["改 b.ts — 不受影响"],"patch":""}',
  );
  assert.deepEqual(report.evidence, ["a.ts:1 — 引号已闭合", "npm test — 12 passing"]);
  assert.deepEqual(report.ruledOut, ["改 b.ts — 不受影响"]);
  assert.deepEqual(evidenceGapsOf(report), []);
  assert.equal(evidenceGapNotice('{"status":"success","conclusion":"ok","key_changes":["a.ts:1 — x"],"evidence":["a.ts:1 — x"]}'), "");
});

test("声称 success 却没有 evidence 时，缺口提示必须回到父 Agent 手上", () => {
  const text = '{"status":"success","conclusion":"搞定了","key_changes":["a.ts:1 — x"]}';
  const report = parseSubagentReport(text);
  assert.deepEqual(report.evidence, []);
  assert.deepEqual(evidenceGapsOf(report), ["no reproducible evidence (path:line or command output)"]);
  assert.match(evidenceGapNotice(text), /^Evidence gaps: no reproducible evidence/);
  assert.match(evidenceGapNotice(text), /re-dispatch once/);
});

test("非 success 或缺改动清单各自只报对应的缺口", () => {
  assert.deepEqual(evidenceGapsOf(parseSubagentReport('{"status":"failed","conclusion":"崩了"}')), []);
  assert.deepEqual(
    evidenceGapsOf(parseSubagentReport('{"status":"success","conclusion":"只调查","evidence":["a.ts:1 — x"]}')),
    ["no changed-file / finding list"],
  );
});
