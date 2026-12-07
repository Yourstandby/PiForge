/**
 * 子 Agent 的工具输出闸门。
 *
 * 真正的上下文爆点不在任务书，而在子 Agent 自己读进来的东西：一次 read 整份
 * 800 行源码 ≈ 10k tokens，两三次就顶到熔断线。主 Agent 那头有 condenseReport
 * 兜着，子 Agent 这头原本一个字节都不削。
 *
 * 这里只做一件事：单个工具结果超过阈值就「掐头留尾」并附一行怎么取细节的提示，
 * 让模型看见的东西保持可读，而不是把窗口塞满后整轮作废。
 */
/** SDK 类型只从适配层拿：直接连包会绕过 agent-host/sdk-adapter.ts 这条升级缝（CI 有闸门）。 */
import type { ExtensionAPI } from "./sdk-adapter.ts";

/** 单个工具结果的字符上限（≈1.5k tokens）。超过就截断。 */
export const MAX_TOOL_RESULT_CHARS = 6_000;
/** 截断时保留的头部比例：定位信息通常在开头。 */
const HEAD_RATIO = 0.7;

export interface TruncatedOutput {
  text: string;
  truncated: boolean;
  /** 原始字符数，仅 truncated 时有意义。 */
  originalChars: number;
}

const tailNote = (originalChars: number, omitted: number) =>
  "\n…[输出截断：原文 " + originalChars + " 字符，此处省略 " + omitted +
  " 字符。需要细节请用 offset/limit 分段读，或用更窄的 grep/find 缩小范围]\n";

/** 纯函数：掐头留尾，中间插一行提示。小于阈值原样返回。 */
export function truncateToolOutput(text: string, maxChars = MAX_TOOL_RESULT_CHARS): TruncatedOutput {
  if (text.length <= maxChars) return { text, truncated: false, originalChars: text.length };
  const head = Math.max(0, Math.round(maxChars * HEAD_RATIO));
  const tail = Math.max(0, maxChars - head);
  const omitted = text.length - head - tail;
  const next = text.slice(0, head) + tailNote(text.length, omitted) + (tail > 0 ? text.slice(-tail) : "");
  return { text: next, truncated: true, originalChars: text.length };
}

/**
 * 装配成 inline extension：session 创建时用 extensionFactories 塞进去，
 * 不写磁盘、不进用户扩展目录（子 Agent 仍是隔离的）。
 */
export function createOutputGuardExtension(maxChars = MAX_TOOL_RESULT_CHARS): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("tool_result", (event) => {
      const blocks = event.content;
      if (!Array.isArray(blocks) || blocks.length === 0) return;
      let changed = false;
      const next = blocks.map((block) => {
        if (!block || block.type !== "text" || typeof block.text !== "string") return block;
        const cut = truncateToolOutput(block.text, maxChars);
        if (!cut.truncated) return block;
        changed = true;
        return { ...block, text: cut.text };
      });
      // 替换 content 会丢掉 structuredContent（SDK 语义），这里本来也只动纯文本块。
      return changed ? { content: next } : undefined;
    });
  };
}
