"use client";

import { isValidElement, useMemo, useState, type ReactNode } from "react";

import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { PREVIEW_CHARS, previewWithConclusion } from "@/lib/collab/preview";
import { emphasizeProse } from "@/lib/collab/prose-emphasis";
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
 * 语气块只由**首词**决定 —— 这是写作者与渲染层之间唯一的约定，不做语义猜测：
 * 一段以「下一步 / 待你」开头就是行动项（该抢注意力），以「自主决策 / 备注」开头
 * 就是审计信息（该退到小字）。其余引用块保持默认语气。
 */
const TONE_BY_LEAD: ReadonlyArray<readonly [string, "action" | "meta"]> = [
  ["下一步", "action"],
  ["接下来", "action"],
  ["还需要你", "action"],
  ["需要你", "action"],
  ["待你", "action"],
  ["等你", "action"],
  ["自主决策", "meta"],
  ["备注", "meta"],
  ["附：", "meta"],
];

/** 取一段 React 子节点里的纯文本：只为了看首个词，不参与渲染。 */
function plainTextOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainTextOf).join("");
  if (isValidElement(node)) return plainTextOf((node.props as { children?: ReactNode }).children);
  return "";
}

const MARKDOWN_COMPONENTS: Components = {
  blockquote({ children }) {
    const head = plainTextOf(children).trimStart();
    const tone = TONE_BY_LEAD.find(([lead]) => head.startsWith(lead))?.[1];
    return <blockquote data-tone={tone}>{children}</blockquote>;
  },
};

/**
 * 流里的一行摘要：每条记录只说一句话（≤20 字），**不带任何展开控件**。
 *
 * 设计稿的入口不在文本上：点作者名（左栏）或点右栏节点 → 右侧抽屉，
 * 那里有该 agent 的完整流水、交付清单、能力与 gate。正文再挂一颗按钮
 * 就是两套"看详细"，互相冲突。
 */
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
  /* 两步：先把散文里的编号还原成列表，再给路径/语气块/微标签打上标记。
     标记只改 markdown 形态，轻重全部由 CSS 决定。 */
  const normalized = useMemo(() => emphasizeProse(normalizeProse(text)), [text]);
  const collapsible = normalized.length > collapseAt;
  /* 结论豁免：折叠时结论句排第一，否则前面一段派活清单就把预算吃光（人看到的是一篇没有结论的回答）。 */
  const body = collapsible && !open ? previewWithConclusion(normalized, PREVIEW_CHARS) : normalized;
  const clipped = collapsible && !open;
  return (
    /* data-clipped 只给样式用：折叠时正文底部要一条渐隐，不然截断处像被刀切过。 */
    <div className={className} data-clipped={clipped ? "true" : undefined}>
      <div className="markdown-body">
        <ReactMarkdown {...MARKDOWN_PLUGINS} components={MARKDOWN_COMPONENTS}>
          {body}
        </ReactMarkdown>
      </div>
      {collapsible && (
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          /* 一颗文字按钮，不是药丸：原先这里是 rounded-full + 紫色底 + 紫色 hover
             （#4F46E5，全站唯一一抹紫），一眼就是模板里抠出来的控件。折开展开在
             正文里本来就该是「一句话 + 下划线」，不该和内容抢注意力。 */
          className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-[#6B7280] underline decoration-[#D5D9E0] underline-offset-[3px] hover:text-[#111827] hover:decoration-[#9AA3B0] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#40566E]"
        >
          <span>{open ? t("collab.collapse") : t("collab.expandRest", { n: normalized.length - PREVIEW_CHARS })}</span>
          <span aria-hidden="true">{open ? "▴" : "▾"}</span>
        </button>
      )}
    </div>
  );
}
