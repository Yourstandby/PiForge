"use client";

import { useMemo, useState } from "react";

import { bodyOf } from "../../lib/collab/summary.ts";

/** 折叠后显示几行。和设计稿的 2–4 行短文对齐。 */
const CLAMP_LINES = 4;
/** 超过这个字数才可能是 4 行以上（中文每行约 40 字）。 */
const LONG_ENOUGH = 150;

/**
 * 左栏一条记录的正文块（设计稿是 `<p className="msg-text">{msg.text}</p>`）。
 *
 * 两种来源：写方给了 summary 就只渲染它（契约里就是"一句话汇报"）；
 * 没有（老记录、或写方没写）就把正文压成多行段落。
 *
 * 折叠只发生在 CSS：全文始终在 DOM 里，Ctrl+F、复制、读屏都能拿到未显示的部分。
 * 在数据层切一刀看着一样，但那半句是真的没了。
 */
export function StreamLine({ text, summary }: { text: string; summary?: string }) {
  const body = useMemo(() => summary || bodyOf(text), [summary, text]);
  const [open, setOpen] = useState(false);
  if (!body) return null;
  const long = body.length > LONG_ENOUGH || body.split("\n").length > CLAMP_LINES;
  const clamped = long && !open;
  /* 首次渲染短回复不加 is-open：那个类带入场动画，会给每条消息都闪一下。 */
  const cls = clamped ? "msg-text is-clamped" : open ? "msg-text is-open" : "msg-text";
  return (
    <>
      <p className={cls}>{body}</p>
      {long && (
        <div className="msg-badge-row">
          <button
            type="button"
            className="msg-badge"
            aria-expanded={open}
            aria-label={`${open ? "收起全文" : "展开全文"}（${body.length} 字）`}
            title={`${open ? "收起全文" : "展开全文"}（${body.length} 字）`}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="msg-badge-dot" aria-hidden="true" />
            <span className="msg-badge-word">{open ? "Close" : "Detail"}</span>
            <span className="msg-badge-caret" aria-hidden="true">
              {open ? "▴" : "▾"}
            </span>
          </button>
        </div>
      )}
    </>
  );
}
