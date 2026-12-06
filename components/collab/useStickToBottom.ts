"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 贴底跟随：滚动区默认跟着新内容走，人往上划就松开，回到底部再自动接上。
 *
 * 为什么不是外面传一个 follow 开关：那要求人手动切，而且「跟随」和「人正在看上面」
 * 是同一个状态的两面 —— 分成两个来源必然打架（新行进来把人拽回底部，正在读的那段
 * 就没了）。这里只认滚动位置这一个事实。
 */

/** 距底部多少像素内算「在底部」。留一点余量，否则行高变化会让人莫名其妙掉出跟随。 */
const STICK_THRESHOLD = 64;

/** 人主动上划后，滚动事件会连发；用 ref 而不是 state 判断，避免每次滚动都重渲染。 */
export function useStickToBottom<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  /** 是否跟随。同时暴露成 state：需要画「回到最新」按钮时读它。 */
  const [stuck, setStuck] = useState(true);
  /** 程序性滚动期间不要把 scroll 事件当成「人往上划了」。 */
  const programmatic = useRef(false);

  const isAtBottom = useCallback((node: T) => {
    return node.scrollHeight - node.scrollTop - node.clientHeight <= STICK_THRESHOLD;
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const node = ref.current;
    if (!node) return;
    programmatic.current = true;
    /* 内容比一屏短时 scrollHeight 会跟着变小，直接赋值比 scrollTo 更稳。 */
    node.scrollTo({ top: node.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    /* 平滑滚动是异步的，过早解除会把动画中的每一帧都当成人的输入。 */
    if (smooth) setTimeout(() => (programmatic.current = false), 400);
    else programmatic.current = false;
  }, []);

  /**
   * 内容变了之后再滚：直接在 effect 里滚会和 DOM 提交抢同一帧，
   * 量到的 scrollHeight 还是旧的，滚出来差一截。
   */
  const followIfStuck = useCallback(() => {
    if (!stuck) return;
    scrollToBottom();
  }, [stuck, scrollToBottom]);

  const onScroll = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    if (programmatic.current) return;
    const atBottom = isAtBottom(node);
    /* 已经贴在底部的连续滚动事件不必重渲染。 */
    setStuck((prev) => (prev === atBottom ? prev : atBottom));
  }, [isAtBottom]);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => node.removeEventListener("scroll", onScroll);
  }, [onScroll]);

  /**
   * 容器自身尺寸变化（窗口缩放、抽屉展开）时，如果本来在底部就继续贴住。
   * 不处理的话：窗口变窄导致换行变多，人会发现自己突然不在底部了。
   */
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stuck) scrollToBottom();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [stuck, scrollToBottom]);

  return { ref, stuck, followIfStuck, scrollToBottom, onScroll };
}
