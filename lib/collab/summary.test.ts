import assert from "node:assert/strict";
import { test } from "node:test";

import { bodyOf, summarize } from "./summary.ts";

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
  assert.equal(summarize("已修，提交 7672539。"), "已修，提交 7672539。");
});

test("bodyOf 保留换行：正文块是多行段落，不是单行截断", () => {
  const body = bodyOf("两个提交：f8408bc 整块搬样式\n9618d6b precommit 5/6");
  assert.equal(body, "两个提交：f8408bc 整块搬样式\n9618d6b precommit 5/6");
});

test("bodyOf 去 markdown 记号与代码围栏，正文一行不少", () => {
  const body = bodyOf("## 结论\n\n```\ncode\n```\n- **已修**：灰度脚本\n1. 第二步\n2. 第三步\n4. 第四步");
  assert.deepEqual(body.split("\n"), ["结论", "已修：灰度脚本", "第二步", "第三步", "第四步"]);
});

test("bodyOf 不在数据层截断：折叠交给渲染层", () => {
  assert.equal(bodyOf("已修。"), "已修。");
  // 这里切一刀，复制/搜索/读屏拿到的就是半句；视觉折叠用 CSS line-clamp 就够。
  assert.equal(bodyOf("字".repeat(400)).length, 400);
});
