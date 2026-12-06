"use client";

import { useMemo } from "react";

import { summarize } from "../../lib/collab/summary.ts";

/**
 * 左栏一条记录：一句话（优先黑板里的 summary，兜底 ≤20 字截断），不加展开控件。
 *
 * 为什么不再用 MarkdownView：设计稿的消息体是纯文本段落，长文本来就不该铺在流里；
 * 要看全文走设计稿的入口 —— 点作者名或右栏节点开右侧抽屉。
 */
export function StreamLine({ text, summary }: { text: string; summary?: string }) {
  /* 写方给了 summary 就用它（模型提炼的），否则本地截一句兜底。 */
  const line = useMemo(() => summary || summarize(text), [summary, text]);
  if (!line) return null;
  return <p className="msg-summary">{line}</p>;
}
