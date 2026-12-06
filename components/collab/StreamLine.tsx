"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { bodyOf } from "../../lib/collab/summary.ts";

/** 折叠后显示几行。和设计稿的 2–4 行短文对齐。 */
const CLAMP_LINES = 4;
/** 超过这个字数才可能是 4 行以上（中文每行约 40 字）。 */
const LONG_ENOUGH = 150;
/** 字牌大致占多宽：贴到容器右边缘时给文字留的余量。 */
const BADGE_ROOM = 74;

/**
 * 左栏一条记录的正文块（设计稿是 `<p className="msg-text">{msg.text}</p>`）。
 *
 * 两种来源：写方给了 summary 就只渲染它（契约里就是"一句话汇报"）；
 * 没有（老记录、或写方没写）就把正文压成多行段落。
 *
 * 折叠只发生在 CSS：全文始终在 DOM 里，Ctrl+F、复制、读屏都能拿到未显示的部分。
 */
export function StreamLine({ text, summary }: { text: string; summary?: string }) {
  const body = useMemo(() => summary || bodyOf(text), [summary, text]);
  const [open, setOpen] = useState(false);
  const paraRef = useRef<HTMLParagraphElement>(null);
  const [tailX, setTailX] = useState<number | null>(null);

  const long = body.length > LONG_ENOUGH || body.split("\n").length > CLAMP_LINES;
  const clamped = long && !open;

  /*
   * 字牌要「贴在文字末位」，纯 CSS 做不到：line-clamp 裁掉的那部分不参与盒模型，
   * 只能量到最后一个可见字符的右边界。二分 Range 找它——O(log n) 次布局查询，
   * 比逐字扫一遍便宜得多。窗口缩放后由 ResizeObserver 重测。
   */
  useEffect(() => {
    const para = paraRef.current;
    if (!para || !long) {
      setTailX(null);
      return;
    }
    const measure = (): void => {
      const node = para.firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE) {
        setTailX(null);
        return;
      }
      const length = (node.textContent ?? "").length;
      if (length < 2) {
        setTailX(null);
        return;
      }
      const lineHeight = Number.parseFloat(getComputedStyle(para).lineHeight) || 22;
      const box = para.getBoundingClientRect();
      /* 折叠态问的是「第 CLAMP_LINES 行的最后一个字」，展开态是「全文最后一个字」。 */
      const limit = clamped ? box.top + lineHeight * CLAMP_LINES - 1 : box.bottom - 1;
      const range = document.createRange();
      let lo = 0;
      let hi = length - 1;
      let last = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        range.setStart(node, mid);
        range.setEnd(node, mid + 1);
        if (range.getBoundingClientRect().top <= limit) {
          last = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (last < 0) {
        setTailX(null);
        return;
      }
      range.setStart(node, last);
      range.setEnd(node, last + 1);
      const x = range.getBoundingClientRect().right - box.left + 6;
      setTailX(Math.min(x, Math.max(0, box.width - BADGE_ROOM)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(para);
    return () => observer.disconnect();
  }, [body, clamped, long, open]);

  if (!body) return null;
  if (!long) return <p className="msg-text">{body}</p>;
  const label = open ? "Close" : "Detail";
  return (
    <div className={clamped ? "msg-clip is-clamped" : "msg-clip"}>
      <p ref={paraRef} className={clamped ? "msg-text is-clamped" : "msg-text is-open"}>
        {body}
      </p>
      <button
        type="button"
        className="msg-badge"
        style={tailX === null ? undefined : { left: tailX, right: "auto" }}
        aria-expanded={open}
        aria-label={`${open ? "收起全文" : "展开全文"}（${body.length} 字）`}
        title={`${open ? "收起全文" : "展开全文"}（${body.length} 字）`}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="msg-badge-dot" aria-hidden="true" />
        <span className="msg-badge-word">{label}</span>
        <span className="msg-badge-caret" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>
    </div>
  );
}
