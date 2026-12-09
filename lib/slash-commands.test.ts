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

test("只能手动调用的技能必须出现在候选里，并标 manualOnly", () => {
  const items = buildSlashCommandItems("", [
    { name: "leibox", description: "组件库", disableModelInvocation: true },
    { name: "fast-anything", description: "加速" },
  ]);
  const leibox = items.find((item) => item.label === "/leibox");
  assert.ok(leibox, "dmi=true 是「只许人手动调」，最该出现在 / 菜单里");
  assert.equal(leibox.manualOnly, true);
  assert.equal(items.find((item) => item.label === "/fast-anything")?.manualOnly, undefined);
});

test("被忽略（dismissed）的技能不出现在候选里 —— 只有激活过的才看得见", () => {
  const items = buildSlashCommandItems("", [
    { name: "kept", description: "留着" },
    { name: "off", description: "忽略掉了", health: { dismissed: true } },
  ]);
  assert.ok(items.some((item) => item.label === "/kept"));
  assert.ok(!items.some((item) => item.label === "/off"));
});

test("准入失败（该标准适用）的技能不占候选位；不适用则不判", () => {
  const items = buildSlashCommandItems("", [
    { name: "bad", health: { admission: { applicable: true, ok: false } } },
    { name: "ext", health: { admission: { applicable: false, ok: false } } },
  ]);
  assert.ok(!items.some((item) => item.label === "/bad"));
  assert.ok(items.some((item) => item.label === "/ext"), "外部技能按路径判准入是假阳性，不能拿它挡候选");
});

test("候选不再被 8 条截断（截断属于渲染层的限高，不是数据层）", () => {
  const skills = Array.from({ length: 30 }, (_, index) => ({ name: "s" + index }));
  const items = buildSlashCommandItems("", skills);
  assert.equal(items.filter((item) => item.kind === "skill").length, 30);
});
