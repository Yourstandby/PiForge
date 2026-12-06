"use client";

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { useI18n } from "./I18nProvider";

/**
 * 与主对话（Transcript）同一套解析插件 + 同一套 `.markdown-body` 排版。
 *
 * 协作页原先自己拿 `<p className="note">` 平铺原始文本，标题、列表、代码块全都
 * 变成一行行小字 —— 这正是「同一段回复在主对话里读得下去、在协作页里读不下去」
 * 的原因。这里不再另立排版，直接复用主对话的 14px/1.68 正文样式。
 */
const MARKDOWN_PLUGINS = { remarkPlugins: [remarkGfm, remarkMath], rehypePlugins: [rehypeKatex] };

/** 超过这个长度就默认收起：一整屏原文铺下来，找重点的成本高于读它的成本。 */
const DEFAULT_COLLAPSE_AT = 640;
/** 收起时保留的字符数。 */
const PREVIEW_CHARS = 420;

/** 截断点尽量落在块边界，别把标题行、列表项、表格行从中间切开。 */
function previewOf(text: string): string {
  const cut = text.slice(0, PREVIEW_CHARS);
  const boundary = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf("\n- "), cut.lastIndexOf("\n|"), cut.lastIndexOf("\n#"));
  return boundary > PREVIEW_CHARS * 0.45 ? cut.slice(0, boundary) : cut;
}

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
  const collapsible = text.length > collapseAt;
  const body = collapsible && !open ? previewOf(text) : text;
  return (
    <div className={className}>
      <div className="markdown-body">
        <ReactMarkdown {...MARKDOWN_PLUGINS}>{body}</ReactMarkdown>
      </div>
      {collapsible && (
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="mt-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-[#4F46E5] hover:bg-[#EEF0FE] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#4F46E5]"
        >
          <span aria-hidden="true">{open ? "▴" : "▾"}</span>
          {open ? t("collab.collapse") : t("collab.expand")}
        </button>
      )}
    </div>
  );
}
