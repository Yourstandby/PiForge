"use client";

import type { Nodes } from "hast";
import { toJsxRuntime, type Components as HastComponents } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import { Fragment, useMemo, type ReactElement } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";

import { renderChatMarkdownHast, type ChatMarkdownOptions } from "@/lib/markdown/t3";

/**
 * 聊天正文唯一的 markdown 入口。
 *
 * 换掉了 react-markdown：它只给我们 remark-gfm + remark-math，中文强调会在标点处断行、
 * 有序列表号码会被重排、行首缩进会被丢弃、Windows 路径会被 autolink 拆坏。管线在
 * `lib/markdown/t3`（从 t3code 搬的 unified 插件集），这里只负责 hast → React。
 *
 * `components` 的形状与 react-markdown 一致（同一份 hast-util-to-jsx-runtime 类型），
 * 所以现有各处自绘的代码块 / 链接 / 图片组件不用改，原地换掉标签即可。
 */
/**
 * `hast-util-to-jsx-runtime` 不管 URL 属性。t3 的渲染器同样自己在转换（markdownRenderer.ts 的
 * `prepare`），这里照搬：只动 html-url-attributes 认可的属性、且该标签在它的名单里。
 */
function applyUrlTransform(tree: Nodes, transform: UrlTransform) {
  if (!("children" in tree)) return;
  for (const child of tree.children) {
    if (child.type !== "element") continue;
    const { properties } = child;
    for (const key in properties) {
      if (!Object.hasOwn(urlAttributes, key)) continue;
      const tags = urlAttributes[key];
      if (tags === null || tags?.includes(child.tagName)) {
        properties[key] = transform(String(properties[key] || ""), key, child);
      }
    }
    applyUrlTransform(child, transform);
  }
}

export function MarkdownBody({
  text,
  components,
  urlTransform = defaultUrlTransform,
  variant,
  breaks,
}: {
  text: string;
  components?: Partial<Components>;
  urlTransform?: UrlTransform;
  variant?: ChatMarkdownOptions["variant"];
  breaks?: boolean;
}) {
  const element = useMemo(
    () => {
      const tree = renderChatMarkdownHast(text, { variant, breaks });
      applyUrlTransform(tree, urlTransform);
      return toJsxRuntime(tree, {
        Fragment,
        components: components as Partial<HastComponents> | undefined,
        ignoreInvalidStyle: true,
        jsx,
        jsxs,
        passKeys: true,
        passNode: true,
      }) as ReactElement;
    },
    [text, variant, breaks, components, urlTransform],
  );
  // 不加包裹元素：调用点原来的 <ReactMarkdown> 也只输出内容本身，包一层会改掉既有排版。
  return element;
}
