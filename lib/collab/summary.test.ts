import assert from "node:assert/strict";
import { test } from "node:test";

import { askOf, summarize } from "./summary.ts";

test("摘要不超过 20 字，超长硬切并加省略号", () => {
  const long = "结论：给 BoardEntry 增加可选的 files 字段，与 assign 放在同一层并走同一套 sanitize。";
  const line = summarize(long);
  assert.ok(line.length <= 21, "长度 " + line.length);
  assert.ok(line.endsWith("…"));
});

test("只取第一句，不再往下读", () => {
  const line = summarize("左栏换成工作日志。右栏 node 行压缩，Gate 贴底。");
  assert.equal(line, "左栏换成工作日志。");
});

test("剥掉 markdown 记号再取首句：标题/列表/反引号/链接", () => {
  assert.equal(summarize("## 结论\n- 已用 board post 回了一条 answer"), "结论");
  assert.equal(summarize("交付见 [commit](https://x/y)，其余照旧。"), "交付见 commit，其余照旧。");
  assert.equal(summarize("跑 `pnpm test` 通过。"), "跑 pnpm test 通过。");
});

test("短句原样返回，不加省略号", () => {
  assert.equal(summarize("左栏改成日志。"), "左栏改成日志。");
});

test("跳过「结论：」「已修」这类引导词，直接说事", () => {
  assert.equal(summarize("结论：给 Board 加字段"), "给 Board 加字段");
  assert.equal(summarize("已修，摘要取首句"), "摘要取首句");
  assert.equal(summarize("完成\n打包了三份"), "打包了三份");
});

test("汇报的第二半：要人做什么", () => {
  assert.equal(askOf("改完了。需要你确认一下灰度范围。"), "需要你确认一下灰度范围。");
  assert.equal(askOf("已提交 9f9951f，precommit 5/5。"), null);
  assert.equal(askOf("跑完了，是否继续下一轮？"), "是否继续下一轮？");
});
