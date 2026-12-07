"use client";

/**
 * 连续工具调用：一行摘要（.tool-toggle），点开才逐条展开。
 *
 * 设计稿里一次 bash 连跑十几条只占一行，展开是用户主动的动作。这里把开关
 * 收进组件自身，左栏流水和右栏线程都只写一行 <ToolGroup …/>，不再各抄一份
 * 展开状态与 aria 属性（之前右栏「有失败就自动展开」，一屏直接被工具刷满）。
 */
import { useState, type ReactNode } from "react";

import type { CollabStreamItem } from "@/lib/collab/model";

export function ToolGroup({
  items,
  renderItem,
}: {
  items: readonly CollabStreamItem[];
  renderItem: (item: CollabStreamItem) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const failed = items.filter((item) => item.tone === "fail").length;
  const last = items[items.length - 1]!;
  /* 组里还有没跑完的：折起来的一行必须看得出"它还活着"，否则十分钟没结果和
     跑完了长得一模一样（字形给一个呼吸动画，样式层 .msg-tools-fold.is-running）。 */
  const running = items.some((item) => item.tone === "running");
  const toggle = () => setOpen((value) => !value);

  return (
    <>
      <div
        className={running && !open ? "tool tool-toggle msg-tools-fold is-running" : "tool tool-toggle"}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          toggle();
        }}
      >
        <span className="tool-glyph msg-tools-glyph" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span className="tool-name">{items.length} 个工具调用</span>
        <span className="tool-args">{last.text}</span>
        {failed > 0 && (
          <span className="tool-res" data-ok="false">
            {failed} 失败
          </span>
        )}
      </div>
      {open &&
        items.map((item) => (
          <div key={item.id} className="mt-0.5">
            {renderItem(item)}
          </div>
        ))}
    </>
  );
}
