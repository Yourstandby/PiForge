import assert from "node:assert/strict";
import { test } from "node:test";

import { splitLiveRows, stabilizeStreaming } from "./stream-live.ts";

test("半截的加粗与行内代码补齐后再交给 markdown", () => {
  assert.equal(stabilizeStreaming("结论：**立绘不动"), "结论：**立绘不动**");
  assert.equal(stabilizeStreaming("看 \`lib/collab/model.ts"), "看 \`lib/collab/model.ts\`");
  /* 已经闭合的不许多加一个标记（否则每帧都多一颗星号）。 */
  assert.equal(stabilizeStreaming("**已闭合** 与 \`代码\`"), "**已闭合** 与 \`代码\`");
});

test("未闭合的围栏补收尾，后半段不被整段排成代码", () => {
  assert.equal(stabilizeStreaming("改这里：\n\`\`\`ts\nconst a = 1;"), "改这里：\n\`\`\`ts\nconst a = 1;\n\`\`\`");
  assert.equal(stabilizeStreaming("\`\`\`ts\nconst a = 1;\n\`\`\`\n看过"), "\`\`\`ts\nconst a = 1;\n\`\`\`\n看过");
});

test("单个星号不补：正文里的乘号与路径片段不能被渲染成斜体", () => {
  assert.equal(stabilizeStreaming("3 * 4 = 12"), "3 * 4 = 12");
  assert.equal(stabilizeStreaming("agent-host/*.ts"), "agent-host/*.ts");
});

test("主 Agent 的进行中记录从流水里摘出来，子 Agent 的留下", () => {
  const rows = [
    { role: "parent", text: "半截回答", streaming: true },
    { role: "subagent", text: "子 Agent 半截", streaming: true },
    { role: "parent", text: "落定的回答" },
  ];
  const { rows: kept, live } = splitLiveRows(rows);
  assert.equal(live?.text, "半截回答", "气泡要拿到那份正文，不能两边都没了");
  assert.deepEqual(kept.map((row) => row.text), ["子 Agent 半截", "落定的回答"]);
});

test("没有进行中记录时原样返回，不凭空造一条", () => {
  const rows = [{ role: "parent", text: "落定的回答" }];
  const { rows: kept, live } = splitLiveRows(rows);
  assert.equal(live, null);
  assert.equal(kept.length, 1);
});
