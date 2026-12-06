"use client";

import { useMemo } from "react";

import { summarize } from "../../lib/collab/summary.ts";

/**
 * 左栏一条记录：一句话（≤20 字），不加展开控件。
 *
 * 为什么不再用 MarkdownView：设计稿的消息体是纯文本段落，长文本来就不该铺在流里；
 * 要看全文走设计稿的入口 —— 点作者名或右栏节点开右侧抽屉。
 */
export function StreamLine({ text }: { text: string }) {
  const line = useMemo(() => summarize(text), [text]);
  if (!line) return null;
  return <p className="msg-summary">{line}</p>;
}
