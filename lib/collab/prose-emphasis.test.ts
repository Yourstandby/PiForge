import assert from "node:assert/strict";
import { test } from "node:test";
import { chipRefs, emphasizeProse } from "./prose-emphasis.ts";

test("路径包成行内代码，交给 CSS 做成 chip", () => {
  const out = chipRefs("改了 lib/collab/prose.ts 与 app/collab-v2.css 两处。");
  assert.ok(out.includes("`lib/collab/prose.ts`"), out);
  assert.ok(out.includes("`app/collab-v2.css`"), out);
});

test("括号里的 sha 变成 chip，正文里的普通词不动", () => {
  const out = chipRefs("这一笔 (d1c22ab) 已提交，见 12345 与 deadbeef。");
  assert.ok(out.includes("(`d1c22ab`)"), out);
  assert.ok(out.includes("12345"), out);
  assert.ok(out.includes("deadbeef"), "裸 sha 不认，避免和变量名撞：" + out);
});

test("已包过反引号与代码块内的路径不重复处理", () => {
  const inline = "见 `lib/a.ts` 的说明";
  assert.equal(chipRefs(inline), inline);
  const fenced = [
    "```",
    "改动 lib/b.ts 与 (d1c22ab)",
    "```",
    "",
    "外观 app/b.css",
  ].join("\n");
  const out = chipRefs(fenced);
  assert.ok(out.includes("改动 lib/b.ts 与 (d1c22ab)"), "代码块原样保留：" + out);
  assert.ok(out.includes("`app/b.css`"), out);
});

test("「下一步」整段变引用块：行动项要靠语气抬亮", () => {
  const out = emphasizeProse("下一步（要你点头）：把计划状态接到进度条上。");
  assert.ok(out.startsWith("> 下一步"), out);
});

test("「自主决策」整段变引用块：审计信息降级，不与正文争位置", () => {
  const out = emphasizeProse("自主决策：跳过 precommit，回滚方式是 git revert。");
  assert.ok(out.startsWith("> 自主决策"), out);
});

test("普通段落不进引用块", () => {
  const text = "先给结论：这是设计缺陷，并非 bug。";
  assert.equal(emphasizeProse(text), text);
});

test("独立成行的短冒号句变微标签，冒号去掉", () => {
  const out = emphasizeProse("为什么老是这样：");
  assert.equal(out, "#### 为什么老是这样");
});

test("长段即便冒号收尾也不升标签：那是正文，不是过渡句", () => {
  const text = "把每一轮的结论、依据、下一步和审计信息都按固定的顺序写出来后：";
  assert.equal(emphasizeProse(text), text);
});

test("URL 包成尖括号 autolink：粗体不被吞，中文句号也不进链接", () => {
  /* GFM 的 literal autolink 只认空白/尖括号收尾，`**url**。` 会把 ** 和整句中文吃进 href。 */
  assert.equal(
    emphasizeProse("地址是 **http://127.0.0.1:8000**。我已在浏览器里打开。"),
    "地址是 **<http://127.0.0.1:8000>**。我已在浏览器里打开。",
  );
  assert.equal(
    emphasizeProse("见 http://127.0.0.1:8000，然后继续。"),
    "见 <http://127.0.0.1:8000>，然后继续。",
  );
  /* 英文句末标点也不该进 href。 */
  assert.equal(emphasizeProse("see http://x.dev."), "see <http://x.dev>.");
});

test("URL 规范化不动围栏 / 行内代码 / 已有链接，且幂等", () => {
  const fenced = "\`\`\`\nnpm run dev -- --url http://127.0.0.1:8000\n\`\`\`";
  assert.equal(emphasizeProse(fenced), fenced);
  const inline = "命令是 `curl http://127.0.0.1:8000`";
  assert.equal(emphasizeProse(inline), inline);
  const mdLink = "[控制台](http://127.0.0.1:8000)";
  assert.equal(emphasizeProse(mdLink), mdLink);
  /* URL 里的路径不能被 chip 成反引号，否则链接被劈成两半。 */
  const withPath = emphasizeProse("见 http://127.0.0.1:8000/docs/readme.md 末尾。");
  assert.equal(withPath, "见 <http://127.0.0.1:8000/docs/readme.md> 末尾。");
  assert.equal(emphasizeProse(withPath), withPath);
});

test("幂等：跑两遍结果相同（结构化内容被拦住）", () => {
  const text = "结论一句。\n\n下一步：把状态接上去 lib/collab/x.ts\n\n- 已做 1\n- 已做 2";
  const once = emphasizeProse(text);
  assert.equal(emphasizeProse(once), once);
});
