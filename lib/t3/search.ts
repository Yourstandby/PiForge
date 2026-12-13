import type { T3TimelineRow } from "./adapter.ts";
import { isTurnFoldRow, type T3FoldableRow } from "./turn-fold.ts";

/**
 * 一行的可搜索文本。
 *
 * 查找条只搜「用户能看见的字」：消息正文、工具名与参数摘要、思考摘要。
 * 不搜 JSON 入参和工具输出全文——那会让命中数失去意义（一次 grep 就能命中几百行）。
 */
export function rowSearchText(row: T3FoldableRow): string {
  // 折叠行：标题 + 折起来的内容一起搜 —— 收起来不等于搜不到。
  if (isTurnFoldRow(row)) {
    return [row.label, ...row.folded.map(rowSearchText)].join("\n");
  }
  switch (row.kind) {
    case "user":
    case "assistant":
      return row.text;
    case "work":
      return row.entries.map((entry) => `${entry.label ?? ""} ${entry.detail ?? ""}`).join("\n");
    // 状态行不是内容，不参与查找。
    case "working":
      return "";
  }
}

/** 命中行的 id 列表（大小写不敏感）。空查询返回空数组，不是「全部命中」。 */
export function findRowMatches(rows: readonly T3FoldableRow[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];
  return rows.filter((row) => rowSearchText(row).toLowerCase().includes(needle)).map((row) => row.id);
}
