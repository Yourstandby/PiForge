/**
 * `codemode` 段的字节稳定层 —— 前缀缓存（prompt caching）的第二个根治点。
 *
 * 背景：SDK 的 codemode 扩展每轮都用 live 状态重渲染这一段（`createCodemodeSection`）：
 *   第 1 轮  `- mcp__fast_anything (connecting: its tools are not listed yet; …)`
 *   连上后   `- mcp__fast_anything: <namespace description>`
 * 而且 `(connecting: …)` 的长度还参与 `perLine` 计算 —— 一个命名空间连上，所有命名空间行
 * 的描述截断宽度会一起变。于是整段 system prompt 字节变化，历史按未命中重发。
 *
 * 这里不改 codemode 的加载 / 发现路径（工具仍按需连接），只在首次渲染时锁存字节：
 * 之后命名空间连上 / 声明增减 / 截断宽度变化都不再改前缀，整段字节在一轮会话里恒定。
 * 代价：会话中途改 MCP 配置后文档仍是旧字节，开新会话刷新（api() 调用本身仍按实时目录解析）。
 */

export const CODEMODE_SECTION = "codemode";

/** `### \`toolName\`` 声明标题、`- nsName ...` 命名空间行、未分组工具清单行。 */
const DECLARATION_HEADING = /^###\s+`([^`]+)`/;
const NAMESPACE_LINE = /^-\s+([^\s(:]+)/;
const UNGROUPED_LINE = /^Tools scripts can call:\s*(.*)$/;

/** 段的**结构签名**：命名空间名 + 声明标题 + 未分组工具名，丢弃连接状态与描述。 */
export function codemodeSectionSignature(section: string): string {
  const parts: string[] = [];
  for (const rawLine of section.split("\n")) {
    const line = rawLine.trim();
    const declaration = DECLARATION_HEADING.exec(line);
    if (declaration) {
      parts.push(`tool:${declaration[1]}`);
      continue;
    }
    const ungrouped = UNGROUPED_LINE.exec(line);
    if (ungrouped) {
      parts.push(`ungrouped:${ungrouped[1].trim()}`);
      continue;
    }
    const namespace = NAMESPACE_LINE.exec(line);
    if (namespace) parts.push(`ns:${namespace[1]}`);
  }
  return parts.join(",");
}

/** 锁存状态：签名 + 首次看到的字节。 */
export interface CodemodeSectionLatch {
  signature: string;
  section: string;
}

/**
 * 把「本轮渲染出来的段」收敛成「可以发出去的段」：
 *   - 空 / undefined → 原样返回；
 *   - 已锁存 → 永远返回首次字节（连接状态 / 描述 / 声明变化都不再改前缀）；
 *   - 首次 → 锁存这一版。
 *
 * 纯函数 + 显式状态：同样的输入序列永远同样的输出，便于单测。
 */
export function stabilizeCodemodeSection(
  section: string | undefined,
  latch: CodemodeSectionLatch | null
): { section: string | undefined; latch: CodemodeSectionLatch | null } {
  if (section === undefined || section.length === 0) return { section, latch };
  // shortcut: 整会话冻结首次字节，改配置后需开新会话刷新文档
  if (latch) return { section: latch.section, latch };
  return { section, latch: { signature: codemodeSectionSignature(section), section } };
}
