"use client";

import { useMemo } from "react";

import { bodyOf } from "../../lib/collab/summary.ts";

/**
 * 左栏一条记录的正文块（设计稿是 `<p className="msg-text">{msg.text}</p>`）。
 *
 * 两种来源：写方给了 summary 就只渲染它（契约里就是"一句话汇报"）；
 * 没有（老记录、或写方没写）就把正文压成 4 行段落。全文永远在抽屉里。
 */
export function StreamLine({ text, summary }: { text: string; summary?: string }) {
  const body = useMemo(() => summary || bodyOf(text), [summary, text]);
  if (!body) return null;
  return <p className="msg-text">{body}</p>;
}
