"use client";

/**
 * 消息作者标题：屏幕上不显示，只给屏幕阅读器。
 *
 * 照 t3code `components/chat/TimelineRowParts.tsx` 的 `MessageAuthorHeading` 搬的
 * （MIT License, Copyright (c) 2026 T3 Tools Inc.）：t3 的对话栏里每条消息开头都有一个
 * `<h3>` 级别的作者名，视觉上 `sr-only`，作用是让读屏用户能按标题在消息之间跳转。
 * 层级固定 3：正文里的 markdown 从 h1 起，消息是它的父级标题。
 */
export const MESSAGE_HEADING_LEVEL = 3;

export function MessageAuthorHeading({ children }: { children: string }) {
  const Tag = `h${MESSAGE_HEADING_LEVEL}` as "h3";
  return <Tag className="sr-only select-none">{children}</Tag>;
}
