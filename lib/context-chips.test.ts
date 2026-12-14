import assert from "node:assert/strict";
import { test } from "node:test";

import { parseContextChips, removeContextChip } from "./context-chips.ts";

test("@ 认文件，$ 认技能，行首 / 认命令", () => {
  const chips = parseContextChips("看下 @src/app.tsx 和 $ponytail:full" + String.fromCharCode(10) + "/review 一下");
  assert.deepEqual(
    chips.map((chip) => [chip.kind, chip.label]),
    [
      ["file", "src/app.tsx"],
      ["skill", "ponytail:full"],
      ["command", "review"],
    ],
  );
});

test("正文中间的 / 不算命令（路径、网址不误判）", () => {
  const chips = parseContextChips("打开 D:/Pi/PiForge 和 https://example.com/a");
  assert.deepEqual(chips, []);
});

test("chip 的 index 指向 token 本身，不含前面的空白", () => {
  const [chip] = parseContextChips("   @a.ts");
  assert.equal(chip!.index, 3);
  assert.equal(chip!.raw, "@a.ts");
});

test("摘 chip 按位置切，同名第二处不受影响", () => {
  const text = "@a.ts 和 @a.ts";
  const [first] = parseContextChips(text);
  assert.equal(removeContextChip(text, first!), " 和 @a.ts");
});

test("没有 chip 的普通文本返回空数组", () => {
  assert.deepEqual(parseContextChips("就是一句话"), []);
});
