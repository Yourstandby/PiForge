"use client";

import type { Nodes } from "hast";
import { toJsxRuntime, type Components as HastComponents } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import { Info, Lightbulb, MessageSquareWarning, OctagonAlert, Star, TriangleAlert } from "lucide-react";
import { Fragment, useMemo, type ReactElement } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";

import { renderChatMarkdownHast, type ChatMarkdownOptions } from "@/lib/markdown/t3";
import { T3MarkdownTable } from "./markdown/t3/T3MarkdownTable";
import { useI18n } from "./I18nProvider";
import type { TranslationKey } from "@/lib/i18n";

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
 * GFM 告警块的呈现。颜色在 `app/globals.css` 的 `[data-markdown-alert]` 里，这里只管结构：
 * 边框 + 一行图标标题 + 原有正文，和 t3 的 `MarkdownBlockquote` 同构。
 */
const ALERTS: Record<string, { labelKey: TranslationKey; Icon: typeof Info }> = {
  insight: { labelKey: "markdown.alert.insight", Icon: Star },
  note: { labelKey: "markdown.alert.note", Icon: Info },
  tip: { labelKey: "markdown.alert.tip", Icon: Lightbulb },
  important: { labelKey: "markdown.alert.important", Icon: MessageSquareWarning },
  warning: { labelKey: "markdown.alert.warning", Icon: TriangleAlert },
  caution: { labelKey: "markdown.alert.caution", Icon: OctagonAlert },
};

/** `> [!NOTE]` 那一类字符串被管线换成了 `data-alert`，这里把它还原成一张卡片。 */
export const MarkdownAlertBlockquote: NonNullable<Components["blockquote"]> = ({ children, ...props }) => {
  const { t } = useI18n();
  // hast 的 data-alert 原样落到 prop 上，类型里没有索引签名，只能就地取。
  const kind = String((props as Record<string, unknown>)["data-alert"] ?? "");
  const alert = ALERTS[kind];
  if (!alert) return <blockquote {...props}>{children}</blockquote>;
  const { Icon } = alert;
  return (
    <div role="note" data-markdown-alert={kind}>
      <p data-markdown-alert-label="">
        <Icon aria-hidden="true" />
        {t(alert.labelKey)}
      </p>
      {children}
    </div>
  );
};

const DEFAULT_COMPONENTS: Partial<Components> = {
  blockquote: MarkdownAlertBlockquote,
  table: T3MarkdownTable as NonNullable<Components["table"]>,
};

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
  /* 调用点自绘的组件优先：它们知道代码块怎么插回输入框、链接怎么打开本地文件。 */
  const merged = useMemo(
    () => (components ? { ...DEFAULT_COMPONENTS, ...components } : DEFAULT_COMPONENTS),
    [components],
  );
  const element = useMemo(() => {
    const tree = renderChatMarkdownHast(text, { variant, breaks });
    applyUrlTransform(tree, urlTransform);
    return toJsxRuntime(tree, {
      Fragment,
      components: merged as Partial<HastComponents>,
      ignoreInvalidStyle: true,
      jsx,
      jsxs,
      passKeys: true,
      passNode: true,
    }) as ReactElement;
  }, [text, variant, breaks, merged, urlTransform]);
  // 不加包裹元素：调用点原来的 <ReactMarkdown> 也只输出内容本身，包一层会改掉既有排版。
  return element;
}
