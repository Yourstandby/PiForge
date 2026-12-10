"use client";

/**
 * 连续工具调用：一行摘要（.tool-toggle），点开才逐条展开。
 *
 * 设计稿里一次 bash 连跑十几条只占一行，展开是用户主动的动作。这里把开关
 * 收进组件自身，左栏流水和右栏线程都只写一行 <ToolGroup …/>，不再各抄一份
 * 展开状态与 aria 属性（之前右栏「有失败就自动展开」，一屏直接被工具刷满）。
 */
import { useState, type ReactNode } from "react";

import { formatToolDuration, type CollabStreamItem } from "@/lib/collab/model";

export function ToolGroup({
  items,
  renderItem,
}: {
  items: readonly CollabStreamItem[];
  renderItem: (item: CollabStreamItem) => ReactNode;
}) {
  /**
   * 失败单独折成一格，两组都不自动展开。
   *
   * 旧行为是「组里有失败就整组摊开」：一次 edit 29 条里有 2 条失败，于是 29 张卡
   * 全铺在屏幕上，把正文挤没。现在把失败摘出来单独成一行（琥珀/红点 + 条数），
   * 成功的那批照旧折着 —— 人照样一眼看见「这里有 2 条失败」，但不会被 27 条成功的
   * 噪音淹掉。要不要看细节，由人点。
   */
  const failedItems = items.filter((item) => item.tone === "fail");
  const okItems = items.filter((item) => item.tone !== "fail");
  const failed = failedItems.length;
  const [open, setOpen] = useState(false);
  /** 失败那一格自己的开合：与正常组各自独立，互不牵连。 */
  const [failOpen, setFailOpen] = useState(false);
  /* 组里还有没跑完的：折起来的一行必须看得出"它还活着"，否则十分钟没结果和
     跑完了长得一模一样（字形给一个呼吸动画，样式层 .msg-tools-fold.is-running）。 */
  const running = items.some((item) => item.tone === "running");
  /* 这一组从第一条开始到最后一条结束的总耗时：人判断"这轮是不是卡了"就靠它。 */
  const duration = (() => {
    const start = items[0]?.at;
    if (typeof start !== "number") return undefined;
    const end = items.reduce((max, item) => Math.max(max, item.at + (item.durationMs ?? 0)), start);
    /* 与逐条工具行同一份写法（formatToolDuration，<1s 出毫秒）：一律取整到秒的话，
       一串 400ms 的调用会显示成「0s」，读起来像这一轮什么都没干。 */
    return formatToolDuration(end - start);
  })();
  const toggle = () => setOpen((value) => !value);
  /**
   * 折叠行的一句摘要：主工具名 +（还有别的工具时）+N。
   *
   * 取的是工具「名」（edit / bash / codemode），而不是它那一长串参数 —— 人在折叠状态
   * 只需知道「这一轮在改文件 / 在跑命令」，具体 argv 点开就有。
   */
  const summary = (() => {
    const names: string[] = [];
    for (const item of items) {
      const name = item.text.trim().split(/\s+/)[0] ?? "";
      if (name && !names.includes(name)) names.push(name);
    }
    if (names.length === 0) return "工具";
    return names.length === 1 ? names[0]! : names[0]! + " +" + (names.length - 1);
  })();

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
        {/*
          折叠行说的是「这一轮干了几件事」，不是「第一条命令长什么样」。

          原来这里印 items[0].text —— 一字不差的整条 argv 或文件绝对路径，于是折叠行
          比展开内容还长，一屏十几行工具把正文挤到看不见。折叠的意义就是压成一行，
          所以这里只留分类：主工具名 +N；完整 argv 留给展开态。
        */}
        <span className="tool-name">{summary}</span>
        <span className="tool-args">{items.length} 条</span>
        {failed > 0 && (
          <span className="tool-res" data-ok="false">
            {failed} 失败
          </span>
        )}
        {duration && <span className="tool-args">{duration}</span>}
      </div>
      {open &&
        okItems.map((item) => (
          <div key={item.id} className="mt-0.5">
            {renderItem(item)}
          </div>
        ))}
      {/* 失败那一格：自己一行、自己开合。成功的那批折着，它照样露在外面 ——
          一眼看得见「这里挂了几条」，点开才看具体报错。 */}
      {failed > 0 && (
        <div
          className="tool tool-toggle msg-tools-fold msg-tools-fail"
          role="button"
          tabIndex={0}
          aria-expanded={failOpen}
          /*
           * 失败不只用红竖线表达：aria-label 让读屏念出「N 条工具调用失败」，
           * 而不只是重复里面的「失败 / 点开查看」。
           *
           * 这里刻意不加 role="alert"：这个块本身已经是 role="button" 且可聚焦，
           * 再叠一个 alert 会让它在出现的瞬间抢走焦点播报，并且两个 role 冲突时
           * 浏览器只认第一个 —— 想要「自动播报」需要外层再包一个 aria-live 容器，
           * 那是结构改动，不在这一步里做。
           */
          aria-label={failed + " 条工具调用失败，展开查看"}
          data-fail="true"
          onClick={() => setFailOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            setFailOpen((value) => !value);
          }}
        >
          <span className="tool-glyph msg-tools-glyph" aria-hidden="true">
            {failOpen ? "▾" : "▸"}
          </span>
          <span className="tool-name">失败</span>
          <span className="tool-res" data-ok="false">
            {failed} 条
          </span>
          <span className="tool-args">点开查看</span>
        </div>
      )}
      {failOpen &&
        failedItems.map((item) => (
          <div key={item.id} className="mt-0.5">
            {renderItem(item)}
          </div>
        ))}
    </>
  );
}
