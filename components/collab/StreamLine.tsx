"use client";

import { useMemo, useState } from "react";

import { bodyOf } from "../../lib/collab/summary.ts";

/** 折叠后显示几行。3 行：正面一眼看到结论，长回答交给「详情」。 */
const CLAMP_LINES = 3;
/** 超过这个字数才可能是 3 行以上（中文每行约 40 字）。 */
const LONG_ENOUGH = 120;

/**
 * 正文分段：一行一段。
 *
 * 以前整段塞进一个 <p> 靠 white-space: pre-wrap 硬换行 —— 视觉上有换行、结构上没有
 * 段落，段间距等于行距，长回答读起来就是"一堵字墙"。这里按空行切成真实段落，
 * 每段再加一点段落级留白，视线才有落点。
 */
function paragraphsOf(body: string): string[] {
  const byBlank = body
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (byBlank.length > 1) return byBlank;
  /* 没有空行、但行数多的（清单式回答）：逐行成段，行首的 - / * / 数字保留。 */
  const lines = body.split("\n").map((line) => line.trimEnd());
  return lines.some((line) => line.trim()) ? lines : [body];
}

/**
 * 左栏一条记录的正文块（设计稿是 `<p className="msg-text">{msg.text}</p>`）。
 *
 * 两种来源：写方给了 summary 就只渲染它（契约里就是"一句话汇报"）；
 * 没有（老记录、或写方没写）就把正文压成多行段落。
 *
 * 折叠只发生在 CSS：全文始终在 DOM 里，Ctrl+F、复制、读屏都能拿到未显示的部分。
 * 展开按钮在正文之外的操作区，别塞进段落流里——那会把行末挤歪，也得跟着测字宽。
 */
export function StreamLine({ text, summary }: { text: string; summary?: string }) {
  const body = useMemo(() => summary || bodyOf(text), [summary, text]);
  const [open, setOpen] = useState(false);
  /* 早退必须在 hook 之后：空正文是常态（工具行、空回复），占位渲染的中途换 hook 数量会炸。 */
  const paragraphs = useMemo(() => (body ? paragraphsOf(body) : []), [body]);
  const long = body.length > LONG_ENOUGH || paragraphs.length > CLAMP_LINES;
  if (!body) return null;

  /** 段落各自成块，展开时逐段出现（不做整块滚动），读长回答有节奏。 */
  const renderBody = (clamped: boolean) => (
    <div className={clamped ? "msg-text is-clamped" : "msg-text is-open"}>
      {paragraphs.map((paragraph, index) => (
        <p key={index} className="msg-para">
          {paragraph}
        </p>
      ))}
    </div>
  );

  if (!long) return renderBody(false);

  const clamped = !open;
  return (
    <div className="msg-clip">
      {renderBody(clamped)}
      <div className="msg-actions">
        <button
          type="button"
          className="msg-badge"
          aria-expanded={open}
          aria-label={`${open ? "收起" : "展开详情"}（${body.length} 字）`}
          title={`${open ? "收起" : "展开详情"}（${body.length} 字）`}
          onClick={() => setOpen((value) => !value)}
        >
          <span>{open ? "收起" : "详情"}</span>
          <span className="msg-badge-caret" aria-hidden="true">
            {open ? "▴" : "▾"}
          </span>
        </button>
      </div>
    </div>
  );
}
