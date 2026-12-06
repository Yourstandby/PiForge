"use client";

import { useMemo, useState } from "react";

import { askOf, summarize } from "../lib/collab/summary.ts";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { PREVIEW_CHARS, previewOf } from "@/lib/collab/preview";
import { normalizeProse } from "@/lib/collab/prose";
import { useI18n } from "./I18nProvider";

/**
 * 与主对话（Transcript）同一套解析插件 + 同一套 `.markdown-body` 排版。
 *
 * 协作页原先自己拿 `<p className="note">` 平铺原始文本，标题、列表、代码块全都
 * 变成一行行小字 —— 这正是「同一段回复在主对话里读得下去、在协作页里读不下去」
 * 的原因。这里不再另立排版，直接复用主对话的 14px/1.68 正文样式。
 */
const MARKDOWN_PLUGINS = { remarkPlugins: [remarkGfm, remarkMath], rehypePlugins: [rehypeKatex] };

/**
 * 流里的一行摘要：默认只给一句话（≤20 字），全文藏在「详情」后面。
 *
 * 和 MarkdownView 的折叠是两件事：折叠是"少读一点"，摘要回答的是"这条讲什么"。
 * 本来就不长的记录直接铺开，别为了一行字也给一颗按钮。
 */
export function MarkdownSummary({ text }: { text: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const full = useMemo(() => normalizeProse(text).trim(), [text]);
  const line = useMemo(() => summarize(text), [text]);
  const ask = useMemo(() => askOf(text), [text]);
  if (!full) return null;
  if (full.length <= line.length) {
    return (
      <div className="markdown-body">
        <ReactMarkdown {...MARKDOWN_PLUGINS}>{full}</ReactMarkdown>
      </div>
    );
  }
  return (
    <div>
      {open ? (
        <div className="markdown-body">
          <ReactMarkdown {...MARKDOWN_PLUGINS}>{full}</ReactMarkdown>
        </div>
      ) : (
        /* 汇报的一半：做完了什么；另一半：要人做什么（没有就不硬凑）。 */
        <p className="msg-summary">
          {line}
          {ask && <span className="msg-ask">{t("collab.report.ask", { ask })}</span>}
        </p>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-[#E1E6EE] bg-[#FBFBFD] px-2 py-[3px] text-[10.5px] font-medium text-[#4B5563] hover:border-[#C7CBF5] hover:bg-[#F4F5FE] hover:text-[#4F46E5] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#4F46E5]"
      >
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
        {open ? t("collab.collapse") : t("collab.detail")}
      </button>
    </div>
  );
}

/** 超过这个长度就默认收起：一整屏原文铺下来，找重点的成本高于读它的成本。 */
const DEFAULT_COLLAPSE_AT = 640;

export function MarkdownView({
  text,
  collapseAt = DEFAULT_COLLAPSE_AT,
  className,
}: {
  text: string;
  /** 传 Infinity 关掉折叠（短提示用不上）。 */
  collapseAt?: number;
  className?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  /* 渲染前把「结论 + 内联 1) 2) 3)」还原成列表：散文里的结构不还原，读者就得自己数编号。 */
  const normalized = useMemo(() => normalizeProse(text), [text]);
  const collapsible = normalized.length > collapseAt;
  const body = collapsible && !open ? previewOf(normalized, PREVIEW_CHARS) : normalized;
  const clipped = collapsible && !open;
  return (
    /* data-clipped 只给样式用：折叠时正文底部要一条渐隐，不然截断处像被刀切过。 */
    <div className={className} data-clipped={clipped ? "true" : undefined}>
      <div className="markdown-body">
        <ReactMarkdown {...MARKDOWN_PLUGINS}>{body}</ReactMarkdown>
      </div>
      {collapsible && (
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-[#E1E6EE] bg-[#FBFBFD] px-2 py-[3px] text-[10.5px] font-medium text-[#4B5563] hover:border-[#C7CBF5] hover:bg-[#F4F5FE] hover:text-[#4F46E5] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#4F46E5]"
        >
          <span aria-hidden="true">{open ? "▴" : "▾"}</span>
          {open
            ? t("collab.collapse")
            : t("collab.expandRest", { n: normalized.length - PREVIEW_CHARS })}
        </button>
      )}
    </div>
  );
}
