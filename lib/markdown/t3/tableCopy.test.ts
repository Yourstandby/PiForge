import assert from "node:assert/strict";
import { test } from "node:test";

import type { Element, Root } from "hast";

import { renderChatMarkdownHast } from "./index.ts";
import { serializeTable, tableToCsv, tableToHtml, tableToMarkdown } from "./tableCopy.ts";

const tableOf = (markdown: string): Element => {
  const root = renderChatMarkdownHast(markdown) as Root;
  const find = (nodes: unknown[]): Element | undefined => {
    for (const node of nodes as Array<{ type: string; tagName?: string; children?: unknown[] }>) {
      if (node.type === "element" && node.tagName === "table") return node as Element;
      const inner = node.children ? find(node.children) : undefined;
      if (inner) return inner;
    }
    return undefined;
  };
  const table = find(root.children);
  assert.ok(table, "管线没有产出 table 元素");
  return table;
};

test("表格导出为 Markdown", () => {
  const table = tableOf("| a | b |\n|---|---|\n| 1 | 2 |");
  assert.equal(tableToMarkdown(table), "| a | b |\n| --- | --- |\n| 1 | 2 |");
});

test("单元格里的竖线被转义，缺列被补齐", () => {
  const table = tableOf("| a | b |\n|---|---|\n| x \\| y | z |\n| only |\n");
  const markdown = tableToMarkdown(table);
  assert.match(markdown, /x \\| y/);
  assert.match(markdown, /\| only \| {2}\|$/m);
});

test("表格导出为 CSV：含逗号的格子加引号", () => {
  const table = tableOf("| a | b |\n|---|---|\n| x,y | \"q\" |");
  assert.equal(tableToCsv(table), 'a,b\n"x,y","""q"""');
});

test("表格导出为 HTML 保留结构", () => {
  const html = tableToHtml(tableOf("| a |\n|---|\n| 1 |"));
  assert.match(html, /<table>/);
  assert.match(html, /<th>a<\/th>/);
  assert.match(html, /<td>1<\/td>/);
});

test("serializeTable 三档分派", () => {
  const table = tableOf("| a |\n|---|\n| 1 |");
  assert.equal(serializeTable(table, "markdown"), tableToMarkdown(table));
  assert.equal(serializeTable(table, "csv"), tableToCsv(table));
  assert.equal(serializeTable(table, "html"), tableToHtml(table));
});
