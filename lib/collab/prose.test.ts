import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeProse } from "./prose.ts";

/** 真实场景：Agent 把「三步走」压成一段散文，编号全藏在标点里。 */
const PROSE =
  "排布原则：先按「阻塞关系」排序而不是按模块排序 —— 谁挡住别人就先做谁。具体三步：1) 铺地基（契约/数据/样式作用域）一次做完，避免所有任务都来改同一处；2) 能并行的按「改动文件集不重叠」切给不同席位，重叠的合并成一条串行；3) 留一条最后统一的收口任务（验证 + 提交），所有并行分支都汇到它。";

test("normalizeProse 把内联编号还原成有序列表", () => {
  const out = normalizeProse(PROSE);
  const lines = out.split("\n");
  assert.ok(lines.some((line) => line.startsWith("1. 铺地基")), out);
  assert.ok(lines.some((line) => line.startsWith("2. 能并行的")), out);
  assert.ok(lines.some((line) => line.startsWith("3. 留一条")), out);
  assert.ok(out.startsWith("排布原则："), "引导句单独成段：" + out.slice(0, 20));
  assert.ok(out.includes("\n\n1. "), "列表与引导句之间要空行");
});

test("被压成一行的小标题与编号各起一段", () => {
  const flat =
    "已提交 abc123，precommit 全绿。 ## 改了什么 **1. 立绘不动，原因是关键帧被批量加了前缀** 浏览器丢帧。 **2. 删掉重复副本** 直接删除。";
  const out = normalizeProse(flat);
  assert.ok(out.includes("\n\n## 改了什么"), out);
  assert.ok(!/\n\n\*\*1\./.test(out) || out.includes("\n\n**1."), out);
  assert.ok(out.includes("## 改了什么"), "标题标记保留，交给 markdown 解析");
  assert.ok(out.split("\n\n").length >= 3, "至少切成三段：" + out);
});

test("句中提到的井号与减号不动", () => {
  const text = "见 #4 那条记录，以及 - 这个减号，都不是块级标记。";
  assert.equal(normalizeProse(text), text);
});

test("normalizeProse 不动孤立编号", () => {
  const text = "详见 2) 条的说明，这里只是引用。";
  assert.equal(normalizeProse(text), text);
});

test("normalizeProse 不动代码块、表格、已有列表、标题", () => {
  /* 反引号在源码里转义容易出错，用字符码拼围栏。 */
  const fence = String.fromCharCode(96).repeat(3);
  const cases = [
    [`${fence}ts\nconst a = 1; 1) x 2) y\n${fence}`, `${fence}ts\nconst a = 1; 1) x 2) y\n${fence}`],
    ["| a | b |\n| --- | --- |\n| 1) | 2) |", "| a | b |\n| --- | --- |\n| 1) | 2) |"],
    ["1. 已有列表 2) 不是编号", "1. 已有列表 2) 不是编号"],
    ["## 标题 1) 2)", "## 标题 1) 2)"],
  ];
  for (const [input, expected] of cases) assert.equal(normalizeProse(input), expected);
});

test("normalizeProse 幂等", () => {
  const once = normalizeProse(PROSE);
  assert.equal(normalizeProse(once), once);
});

test("normalizeProse 编号不递增时保持原样", () => {
  const text = "第一点 1) 甲 3) 乙";
  assert.equal(normalizeProse(text), text);
});
