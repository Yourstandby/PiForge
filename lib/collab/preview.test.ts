import assert from "node:assert/strict";
import { test } from "node:test";
import { conclusionOf, previewOf, previewWithConclusion } from "./preview.ts";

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

test("结论豁免：前面一大段把预算吃光，结论仍然出现在预览里", () => {
  const text = [
    "改动范围：新增 agent-host/delegate-wire.ts，并允许在工具执行适配层加接线。",
    "",
    "任务：把已存在的 A 主闸接进真实的工具执行路径，默认关闭、打开时能拒绝跨目录写入。",
    "",
    "**结论**：闸门已接进 tool_call，测试 23/23，默认关。",
    "",
    "## 改了什么",
    "",
    "- 新增 delegate-wire.ts",
  ].join("\n");
  const plain = previewOf(text, 120);
  assert.ok(!plain.includes("结论"), "原规则会把结论折进去（这就是那个 bug）");
  const withConclusion = previewWithConclusion(text, 180);
  assert.ok(withConclusion.startsWith("**结论**"), "结论必须排第一：" + JSON.stringify(withConclusion.slice(0, 40)));
  assert.ok(withConclusion.includes("tool_call"), "结论句完整保留");
});

test("结论豁免：没有结论段时与原规则逐字相同", () => {
  const text = ["第一段说明。", "", "第二段说明。"].join("\n");
  assert.equal(previewWithConclusion(text, 250), previewOf(text, 250));
});

test("结论豁免：只认段首自报，不猜正文里的因此/所以", () => {
  assert.equal(conclusionOf("因此这一轮什么都不用做。"), null);
  assert.equal(conclusionOf("所以：不行"), null);
  assert.equal(conclusionOf("**结论**：可以"), "**结论**：可以");
  assert.equal(conclusionOf("结论: 可以"), "结论: 可以");
});
