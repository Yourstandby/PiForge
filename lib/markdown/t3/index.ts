/**
 * t3code 的 markdown 渲染管线（MIT License, Copyright (c) 2026 T3 Tools Inc.）。
 *
 * 搬过来的部分：`packages/shared/src/markdown*.ts` 那一套 unified 插件（CJK 友好强调/删除线、
 * GFM 告警块、有序列表号码保真、列表缩进归一、Windows 路径不被 autolink 拆坏、行首空白保真、
 * 图片主题源、清洗 schema），加上按需运行的 rehype-raw。
 *
 * 没搬的部分：t3 线上真正跑的 `apps/web/src/markdown/wordsHast.ts`（1743 行手写解析器，
 * 依赖 @pierre/words 的 WASM 与 client-runtime 源码控制模块）。这里用的是同一套语义的
 * unified 实现 —— t3 的 shared 管线本来就是照 wordsHast 的行为写的（"as the web renderer's
 * cjk option does"），插件级测试也在，只是渲染结果走 hast → JSX 而不是 WASM。
 *
 * PiForge 的差异：数学公式仍用 remark-math + rehype-katex（t3 是 wordsHast 画 SVG）。
 * katex 必须在清洗之后跑 —— 它自己生成 span/MathML，走 defaultSchema 会被剥干净；
 * 清洗 schema 只补了数学占位节点需要的 `className`。
 */
import type { Root } from "hast";
import rehypeKatex from "rehype-katex";
import rehypeSanitize from "rehype-sanitize";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified, type PluggableList, type Processor } from "unified";

import { CHAT_MARKDOWN_SANITIZE_SCHEMA } from "./markdownHast.ts";
import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  CHAT_USER_MARKDOWN_REMARK_PLUGINS,
} from "./markdownPipeline.ts";

export { chatMarkdownImageSource, type ChatMarkdownImageProperties } from "./markdownPipeline.ts";
export { splitMarkdown } from "./markdownChunks.ts";
export { markdownMathRanges, mayContainMath } from "./markdownMath.ts";

/**
 * 数学占位节点（`<span class="math math-inline">`）要活过清洗，否则 rehype-katex 找不到可替换的节点。
 * 只开 className，不开 style —— katex 自己的输出在清洗之后生成，不经过这里。
 */
const SANITIZE_SCHEMA = {
  ...CHAT_MARKDOWN_SANITIZE_SCHEMA,
  attributes: {
    ...CHAT_MARKDOWN_SANITIZE_SCHEMA.attributes,
    div: [...(CHAT_MARKDOWN_SANITIZE_SCHEMA.attributes?.div ?? []), "className"],
    span: [...(CHAT_MARKDOWN_SANITIZE_SCHEMA.attributes?.span ?? []), "className"],
  },
};

/** t3 的清洗步骤是 rehype 列表的最后一项，这里把它换成本地 schema，再把 katex 挂在末尾。 */
const REHYPE_PLUGINS: PluggableList = [
  ...CHAT_MARKDOWN_REHYPE_PLUGINS.slice(0, -1),
  [rehypeSanitize, SANITIZE_SCHEMA],
  [rehypeKatex, { throwOnError: false, output: "html" }],
];

export type ChatMarkdownVariant = "assistant" | "user";

export interface ChatMarkdownOptions {
  /**
   * `user`：单波浪号不当删除线（`~/a` 是路径）、手写列表号码保真、行首空格保留 —— 用户在输入框里
   * 看到的排版就是发出去后的排版。
   */
  readonly variant?: ChatMarkdownVariant;
  /** 单个换行渲染成 `<br>`（remark-breaks）。t3 默认开，PiForge 保持历史行为默认关。 */
  readonly breaks?: boolean;
}

const processors = new Map<string, Processor<Root, Root, Root, Root, string>>();

export function createChatMarkdownProcessor(
  options: ChatMarkdownOptions = {},
): Processor<Root, Root, Root, Root, string> {
  const variant = options.variant ?? "assistant";
  const breaks = options.breaks ?? false;
  const key = `${variant}:${breaks}`;
  const cached = processors.get(key);
  if (cached) return cached;

  let processor = unified().use(remarkParse).use(remarkMath);
  processor = processor.use(
    breaks ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS : CHAT_MARKDOWN_REMARK_PLUGINS,
  );
  if (variant === "user") processor = processor.use(CHAT_USER_MARKDOWN_REMARK_PLUGINS);
  const built = processor
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(REHYPE_PLUGINS) as unknown as Processor<Root, Root, Root, Root, string>;
  processors.set(key, built);
  return built;
}

/** 一段 markdown → 清洗后的 hast 树。纯函数，输入相同输出相同，可以自己缓存。 */
export function renderChatMarkdownHast(markdown: string, options: ChatMarkdownOptions = {}): Root {
  const processor = createChatMarkdownProcessor(options);
  return processor.runSync(processor.parse(markdown)) as Root;
}
