/**
 * 表格复制（Markdown / CSV / HTML）。
 *
 * 移植自 t3code `apps/web/src/markdown-clipboard.ts` 的同名能力（MIT License,
 * Copyright (c) 2026 T3 Tools Inc.），但换了取数方式：t3 从 DOM 里 `querySelector('table')`
 * 再序列化，这里直接吃渲染用的 hast 节点 —— 同一棵树，纯函数，能在 node 里跑测试。
 */
import type { Element, ElementContent } from "hast";
import { toHtml } from "hast-util-to-html";

export type TableCopyFormat = "markdown" | "csv" | "html";

function cellText(node: ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return "";
  if (node.tagName === "br") return " ";
  return node.children.map(cellText).join("");
}

function rowsOf(table: Element): Array<{ header: boolean; cells: string[] }> {
  const rows: Array<{ header: boolean; cells: string[] }> = [];
  const walk = (nodes: ElementContent[]) => {
    for (const node of nodes) {
      if (node.type !== "element") continue;
      if (node.tagName === "tr") {
        const cells = node.children.filter(
          (cell): cell is Element =>
            cell.type === "element" && (cell.tagName === "td" || cell.tagName === "th"),
        );
        rows.push({
          header: cells.length > 0 && cells.every((cell) => cell.tagName === "th"),
          cells: cells.map((cell) => cellText(cell).replace(/\s+/g, " ").trim()),
        });
        continue;
      }
      // thead / tbody / tfoot
      if (node.tagName === "thead" || node.tagName === "tbody" || node.tagName === "tfoot") {
        walk(node.children);
      }
    }
  };
  walk(table.children);
  return rows;
}

const escapeCell = (value: string) => value.replace(/\|/g, "\\|");

export function tableToMarkdown(table: Element): string {
  const rows = rowsOf(table);
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.cells.length));
  const pad = (cells: string[]) => [
    ...cells.map(escapeCell),
    ...Array<string>(width - cells.length).fill(""),
  ];
  const [head, ...body] = rows;
  const lines = [
    `| ${pad(head.cells).join(" | ")} |`,
    `| ${Array<string>(width).fill("---").join(" | ")} |`,
    ...body.map((row) => `| ${pad(row.cells).join(" | ")} |`),
  ];
  return lines.join("\n");
}

export function tableToCsv(table: Element): string {
  const quote = (value: string) =>
    /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  return rowsOf(table)
    .map((row) => row.cells.map(quote).join(","))
    .join("\n");
}

export function tableToHtml(table: Element): string {
  return toHtml(table);
}

export function serializeTable(table: Element, format: TableCopyFormat): string {
  switch (format) {
    case "markdown":
      return tableToMarkdown(table);
    case "csv":
      return tableToCsv(table);
    default:
      return tableToHtml(table);
  }
}
