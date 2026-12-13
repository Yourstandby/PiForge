import test from "node:test";
import assert from "node:assert/strict";

import { splitEscapes, tokenizeCode } from "./highlight.ts";

/**
 * 词法级着色：认对「关键字 / 命令 / 字符串 / 数字 / flag / 变量 / 函数 / 属性 / 类型」
 * 就够，别指望它理解语法。这里钉每一类都能被认出来，且不吞字。
 */
const nonPlain = (source: string) =>
  tokenizeCode(source)
    .filter((token) => token.kind !== "plain")
    .map((token) => `${token.kind}:${token.text}`);

test("行首命令走 function 色，普通参数不变色", () => {
  assert.deepEqual(nonPlain("cd /d/Pi && python -c x"), [
    "function:cd",
    "path:/d/Pi",
    "operator:&&",
    "function:python",
    "flag:-c",
  ]);
});

test("关键字与常量分开", () => {
  assert.deepEqual(nonPlain("if ready: return None"), [
    "keyword:if",
    "keyword:return",
    "constant:None",
  ]);
});

test("函数调用、属性、类型分别上色", () => {
  assert.deepEqual(nonPlain("readFile(path); foo.bar = new Thing"), [
    "function:readFile",
    "operator:;",
    "property:bar",
    "operator:=",
    "keyword:new",
    "type:Thing",
  ]);
});

test("字符串、注释、数字、变量", () => {
  // 注释吃掉行尾（真实行为）：42 / $HOME 落在注释里，不再单独上色。
  assert.deepEqual(nonPlain(`echo "a b" # 注释 42 $HOME`), [
    "function:echo",
    "string:\"a b\"",
    "comment:# 注释 42 $HOME",
  ]);
  assert.deepEqual(nonPlain("x = 42 + $HOME"), [
    "operator:=",
    "number:42",
    "operator:+",
    "variable:$HOME",
  ]);
});

test("转义单独成段", () => {
  const [string] = tokenizeCode(`x = "a\\nb"`).filter((token) => token.kind === "string");
  assert.ok(string);
  assert.deepEqual(splitEscapes(string), [
    { text: '"a', kind: "string" },
    { text: "\\n", kind: "escape" },
    { text: 'b"', kind: "string" },
  ]);
});

test("正文不丢字不回退", () => {
  const source = "import io\n\np = 1\n";
  assert.equal(
    tokenizeCode(source)
      .map((token) => token.text)
      .join(""),
    source,
  );
});
