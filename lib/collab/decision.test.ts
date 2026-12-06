import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "@contract/domains/board";
import { choicesFromText, openQuestion } from "./decision.ts";

const entry = (over: Partial<BoardEntry>): BoardEntry => ({
  seq: 1,
  at: 1_700_000_000_000,
  author: { id: "sub", name: "ui-analytics", role: "subagent" },
  kind: "question",
  text: "",
  ...over,
});

test("编号清单抠成按钮", () => {
  const choices = choicesFromText("现在写 JS 逻辑，两条路：\n1. 先补单测再写\n2. 直接写页面，跑通再补");
  assert.deepEqual(
    choices.map((choice) => choice.label),
    ["先补单测再写", "直接写页面，跑通再补"],
  );
});

test("破折号 / 圆点清单同样认", () => {
  assert.equal(choicesFromText("选一个：\n- 用 fleet\n- 用 subagent").length, 2);
  assert.equal(choicesFromText("选一个：\n• A 方案\n• B 方案").length, 2);
});

test("行内二选一：「还是」/「/」/「or」", () => {
  assert.deepEqual(
    choicesFromText("现在写 JS 逻辑还是先补测试？").map((choice) => choice.label),
    ["现在写 JS 逻辑", "先补测试？"],
  );
  assert.equal(choicesFromText("用 fleet / 用 subagent").length, 2);
  assert.equal(choicesFromText("port to rust or keep typescript").length, 2);
});

test("不带空格的斜杠不劈词", () => {
  assert.deepEqual(choicesFromText("改前端/接口"), []);
});

test("只有一句话就是问句，不硬造选项", () => {
  assert.deepEqual(choicesFromText("现在写 JS 逻辑："), []);
  assert.deepEqual(choicesFromText(""), []);
});

test("选项去重并封顶 4 个", () => {
  const text = "1. A\n2. A\n3. B\n4. C\n5. D\n6. E";
  const labels = choicesFromText(text).map((choice) => choice.label);
  assert.deepEqual(labels, ["A", "B", "C", "D"]);
});

test("未决提问：最后一条 question 还开着", () => {
  const ask = openQuestion([
    entry({ seq: 3, kind: "note", text: "开工" }),
    entry({ seq: 4, text: "现在写 JS 逻辑：先测还是先写？" }),
  ]);
  assert.equal(ask?.seq, 4);
});

test("answer 抵消提问，用户自己写的一条也算有下文", () => {
  assert.equal(openQuestion([entry({ seq: 1 }), entry({ seq: 2, kind: "answer", text: "先写" })]), null);
  assert.equal(
    openQuestion([
      entry({ seq: 1 }),
      entry({ seq: 2, kind: "note", author: { id: "me", name: "我", role: "user" }, text: "按 1 来" }),
    ]),
    null,
  );
});

test("人审门提问不接管：它有自己的按钮组", () => {
  assert.equal(openQuestion([entry({ seq: 1, text: "t-42 等你批：改好了" })]), null);
});
