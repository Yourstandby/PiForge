import assert from "node:assert/strict";
import { test } from "node:test";
import { previewOf } from "./preview.ts";

/** 折叠预览最要紧的一条：切点必须落在段落之间，不能漏出半行 Markdown。 */
test("previewOf 不把标题行切成 #4 这样的残片", () => {
  const text = [
    "已提交 a3d92df。",
    "",
    "## 1. 立绘不动",
    "",
    "原因是关键帧选择器被批量加了前缀，" + "很长的说明文字。".repeat(90),
    "",
    "## 4. 首帧闪烁 / hydration",
    "",
    "动效档位与头像覆盖都在 localStorage。",
  ].join("\n");
  const preview = previewOf(text, 420);
  assert.ok(preview.length < text.length, "应当真的收起了");
  assert.ok(!/\n#+\s*$/.test(preview), "不该以孤零零的标题标记收尾");
  assert.ok(!/(^|\n)#\d*$/.test(preview), "不该出现 #4 这类残片");
  assert.ok(!/^#{1,6}\s/m.test(preview.split("\n\n").at(-1) ?? ""), "结尾不该是孤立标题：" + JSON.stringify(preview.slice(-40)));
  assert.ok(preview.length > 40, "预览不能空着");
});

test("previewOf 段落边界优先，短消息原样返回", () => {
  assert.equal(previewOf("很短的一句话"), "很短的一句话");
});

test("previewOf 单段超长时按行切，且丢掉末尾不完整的行", () => {
  const text = Array.from({ length: 60 }, (_, i) => "第" + i + "行内容").join("\n");
  const preview = previewOf(text, 100);
  const lines = preview.split("\n");
  assert.ok(lines.length > 1, "至少保留一行");
  assert.ok(lines.every((line) => /^第\d+行内容$/.test(line)), "每一行都完整：" + JSON.stringify(lines));
  assert.ok(preview.length <= 100);
});

test("previewOf 代码围栏被切断时自动补收尾", () => {
  const text = ["说明文字", "", "```ts", ...Array.from({ length: 80 }, (_, i) => "const a" + i + " = " + i + ";"), "```", "", "结尾"].join("\n");
  const preview = previewOf(text, 200);
  const fences = (preview.match(/^```/gm) ?? []).length;
  assert.equal(fences % 2, 0, "围栏必须成对：" + JSON.stringify(preview.slice(-40)));
});
