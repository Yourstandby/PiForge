import assert from "node:assert/strict";
import test from "node:test";
import { applySlashInsert, buildSlashCommandItems, getSlashTriggerQuery } from "./slash-commands.ts";

test("开头的一条命令被整段替换，不会粘成两条", () => {
  const out = applySlashInsert("/co", 3, "/compact ");
  assert.equal(out.text, "/compact ");
  assert.equal(out.caret, 9);
});

test("光标在句中插入：保留前后正文", () => {
  const out = applySlashInsert("帮我看下 ", 5, "/leibox ");
  assert.equal(out.text, "帮我看下 /leibox ");
});

test("光标越界不抛错，按正文长度处理", () => {
  const out = applySlashInsert("/x", 99, "/y ");
  assert.equal(out.text, "/y ");
  assert.equal(out.caret, 3);
});

test("斜杠只在行首触发，空格终止查询", () => {
  assert.equal(getSlashTriggerQuery("/ski", 4), "ski");
  assert.equal(getSlashTriggerQuery("/sk i", 5), null);
  assert.equal(getSlashTriggerQuery("a /sk", 5), null);
  assert.equal(getSlashTriggerQuery("/sk\n/x", 7), null);
});

test("停用模型调用的技能不进候选", () => {
  const items = buildSlashCommandItems("", [
    { name: "leibox", description: "组件库" },
    { name: "secret", disableModelInvocation: true },
  ]);
  assert.ok(items.some((item) => item.label === "/leibox"));
  assert.ok(!items.some((item) => item.label === "/secret"));
});
