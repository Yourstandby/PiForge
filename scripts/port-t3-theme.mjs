#!/usr/bin/env node
/**
 * 把 T3 Code 的设计令牌搬进 PiForge，生成 `app/t3.css` 的作用域层。
 *
 * 目的：`components/t3/**` 里的组件是从 T3 Code（MIT © 2026 T3 Tools Inc.，
 * https://github.com/t3tools/t3code）逐文件移植过来的，它们写的是 T3 的工具类名
 * （`bg-primary` / `text-muted-foreground` / `rounded-md`…）。那些类的取值必须也是 T3 的，
 * 否则「1:1」只是长得像。
 *
 * 为什么要脚本而不是手抄：
 *   1. 令牌有一百多个，手抄必然丢值；
 *   2. T3 上游更新后重跑一次就同步，行号漂移也只需要改 REGION；
 *   3. 生成物是死文件，评审看 diff 就够，不需要理解 T3 的整个 index.css。
 *
 * 隔离方式（关键）：T3 的令牌全部落在 `[data-t3]` 子树里，PiForge 现有的
 * `:root`（浅色）/`:root[data-theme="dark"]`（夜晚）一个字都不改，所以老界面不受影响。
 *
 * 用法：node scripts/port-t3-theme.mjs [t3 index.css 路径]
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SRC = process.argv[2] ?? "D:/Pi/t3code/apps/web/src/index.css";
const T3_ROOT = path.dirname(SRC);
const OUT = new URL("../app/t3.css", import.meta.url);

/** 取出从 `cursor` 起第一个 `{` 的块内容，返回 [内容, 块结束下标]。 */
function takeBlock(text, cursor) {
  const open = text.indexOf("{", cursor);
  if (open === -1) throw new Error("找不到起始 {");
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return [text.slice(open + 1, i), i];
    }
  }
  throw new Error("块没有闭合");
}

/** 只保留顶层的声明行；嵌套的 @variant / @media 组整段跳过。 */
function topLevelDecls(body) {
  const kept = [];
  let depth = 0;
  let line = "";
  for (const raw of body.split("\n")) {
    line = raw;
    if (depth === 0 && !raw.trim().startsWith("@")) kept.push(raw);
    for (const ch of raw) {
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    }
    if (depth < 0) throw new Error(`缩进越界：${line}`);
  }
  return kept.join("\n").trim();
}

/** `@variant dark { … }` 的内容。 */
function variantBlock(body, name) {
  const at = body.search(new RegExp(`@variant ${name}\\s*\\{`));
  if (at === -1) return "";
  return topLevelDecls(takeBlock(body, at)[0]);
}

/** Tailwind 的 --alpha() 只在它自己的管线里有效，落到普通 CSS 前换成 rgb()。 */
function rewriteAlpha(css) {
  return css.replace(/--alpha\(var\(--color-(white|black)\)\s*\/\s*([^)]*)\)/g, (_m, tone, pct) => {
    const [r, g, b] = tone === "white" ? [255, 255, 255] : [0, 0, 0];
    return `rgb(${r} ${g} ${b} / ${pct.trim()})`;
  });
}

const index = readFileSync(SRC, "utf8");
// 令牌所在的 :root 是唯一带 --background 的那个（前面还有 app 几何、字体等别的 :root）。
const paletteStart = index.indexOf("--background:");
const rootStart = index.lastIndexOf(":root {", paletteStart);
const [palette] = takeBlock(index, rootStart);
const light = rewriteAlpha(topLevelDecls(palette));
const dark = rewriteAlpha(variantBlock(palette, "dark"));

if (!light.includes("--background:") || !dark.includes("--background:"))
  throw new Error("令牌块没取对：浅色/夜晚任一为空");

/** 把一段声明解析成 name → value（值都写在同一行，够用）。 */
function toMap(decls) {
  const map = new Map();
  for (const line of decls.split("\n")) {
    const match = line.match(/^\s*(--[\w-]+):\s*(.+?);\s*$/u);
    if (match) map.set(match[1], match[2]);
  }
  return map;
}

const lightMap = toMap(light);
const darkMap = toMap(dark);

/** 取 T3 的值；缺了就直接炸，别静默生成一个缺色的主题。 */
function pick(map, name, fallbackMap) {
  // 夜晚那一段只覆盖有变化的令牌（比如 --primary-foreground 直接继承浅色），缺了往浅色取。
  const value = map.get(name) ?? fallbackMap?.get(name);
  if (!value) throw new Error(`T3 令牌 ${name} 没取到`);
  return value;
}

/**
 * 把 PiForge 外壳的语义色改写成 T3 的配色。
 *
 * 为什么要"改名映射"而不是直接把 T3 的调色板放到 :root：
 * `--accent` 和 `--border` 两边含义**完全不同**（PiForge 的 accent 是蓝主色，
 * T3 的 accent 是 hover 底色；border 一个是浅灰线、一个是 T3 的边界色）。
 * 把 T3 的名字铺到 :root 会把这些组件的颜色一起带偏。
 * 所以：PiForge 的名字保留，值换成 T3 对应角色。
 * 夜晚上限由 `--appearance-*` 那套对比度层控制，这里不做。
 */
function shellBlock(map, selector, fallbackMap) {
  const bg = pick(map, "--background", fallbackMap);
  const card = pick(map, "--card", fallbackMap);
  const popover = pick(map, "--popover", fallbackMap);
  const fg = pick(map, "--foreground", fallbackMap);
  const mutedFg = pick(map, "--muted-foreground", fallbackMap);
  const muted = pick(map, "--muted", fallbackMap);
  const accentSurface = pick(map, "--accent", fallbackMap);
  const border = pick(map, "--border", fallbackMap);
  const primary = pick(map, "--primary", fallbackMap);
  const primaryFg = pick(map, "--primary-foreground", fallbackMap);
  const error = pick(map, "--error", fallbackMap);
  return `${selector} {
  /* 原始变量：夜晚模式那张「浅色字面量 → 令牌」映射表读的是这一组。 */
  --bg: ${bg};
  --bg-panel: ${card};
  --bg-elevated: ${popover};
  --bg-hover: ${accentSurface};
  --bg-selected: ${muted};
  --bg-subtle: ${muted};
  --border: ${border};
  --divider: ${border};
  --text: ${fg};
  --text-strong: ${fg};
  --text-muted: ${mutedFg};
  --text-dim: ${mutedFg};
  --accent: ${primary};
  --accent-soft: color-mix(in srgb, ${primary} 16%, transparent);
  --accent-contrast: ${primaryFg};
  --danger: ${error};
  --material-popover: ${popover};
  /* 字体也换掉：行高与字形宽度直接决定观感，沿用 PiForge 的 Inter 就只是"像"。 */
  --font-sans: ${fontBlock.sans};
  --font-mono: ${fontBlock.mono};

  /* Tailwind 工具类读的是这一组（@theme 里写死字面量的那几个要一起改）。 */
  --color-bg: ${bg};
  --color-bg-panel: ${card};
  --color-bg-elevated: ${popover};
  --color-bg-hover: ${accentSurface};
  --color-bg-selected: ${muted};
  --color-bg-subtle: ${muted};
  --color-ink: ${fg};
  --color-ink-soft: ${fg};
  --color-ink-muted: ${mutedFg};
  --color-ink-faint: ${mutedFg};
  --color-text: ${fg};
  --color-text-strong: ${fg};
  --color-text-muted: ${mutedFg};
  --color-text-dim: ${mutedFg};
  --color-line: ${border};
  --color-divider: ${border};
  --color-border-subtle: ${border};
  --color-accent: ${primary};
  --color-accent-strong: ${primary};
  --color-accent-hover: ${primary};
  --color-accent-soft: color-mix(in srgb, ${primary} 16%, transparent);
  --color-accent-contrast: ${primaryFg};
  --color-danger: ${error};
}`;
}

/**
 * 顶层规则扫描：返回 [{ selector, body }]。@layer / @media 这类块整体跳过
 * （markdown 排版不在里面）。
 */
function topLevelRules(css) {
  const rules = [];
  let depth = 0;
  let start = 0;
  let bodyStart = -1;
  for (let i = 0; i < css.length; i += 1) {
    const char = css[i];
    if (char === "{") {
      if (depth === 0) {
        const selector = css.slice(start, i).trim();
        if (selector.startsWith("@")) {
          // 整个 at-rule 跳过
          depth = 1;
          bodyStart = -1;
          // 找到配对的 }
          let d = 1;
          let j = i + 1;
          for (; j < css.length && d > 0; j += 1) {
            if (css[j] === "{") d += 1;
            else if (css[j] === "}") d -= 1;
          }
          i = j - 1;
          depth = 0;
          start = i + 1;
          continue;
        }
        bodyStart = i;
      }
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0 && bodyStart !== -1) {
        rules.push({
          selector: css.slice(start, bodyStart).trim(),
          body: css.slice(bodyStart + 1, i),
        });
        bodyStart = -1;
        start = i + 1;
      }
    } else if (depth === 0 && char === ";" && bodyStart === -1) {
      start = i + 1; // 顶层 @import / @custom-variant 之类
    }
  }
  return rules;
}

/**
 * T3 的 markdown 排版（`.chat-markdown`）。
 *
 * 这块是"图1 和图2 差在哪"的一半答案：T3 的 h2 是 1.125rem 加粗、段距 0.65rem、
 * 行内代码是带底色的 chip、表格是细线不带外框。PiForge 的 `.markdown-body` 是另一套。
 * 只搬选择器里带 chat-markdown 的规则，`.composer-tiptap`（T3 输入框的同类排版）丢掉——
 * 我们没有 tiptap。`--contrast-*` 那层对比度包装没有搬，直接落到原令牌。
 */
function markdownRules() {
  /** 按顶层逗号切选择器列表（:is(a, b) 里的逗号不算）。 */
  const splitSelectors = (selector) => {
    const parts = [];
    let depth = 0;
    let current = "";
    for (const char of selector) {
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      if (char === "," && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
      current += char;
    }
    parts.push(current);
    return parts;
  };

  /**
   * 只在 PiForge 的 DOM 里存在的东西才值得搬：
   *   - `chat-markdown-codeblock` / `-shiki` / `-table-container` / `data-language` 是 T3
   *     代码块与表格组件的内部类名，PiForge 的对应组件用的是自己那套（`markdown-table-*`、
   *     `T3CodeBlock`），这些规则搬过来是死代码，还会把嵌套语法（`&`）带进纯 CSS。
   *   - 文件链接 chip、主题编辑器、滚动条 slot 同理。
   */
  const IRRELEVANT = /codeblock|shiki|table-container|data-language|scroll-area|data-slot|file-link|context-chip|data-markdown-image-link|user-message-markdown|data-theme-id/gu;
  /**
   * 先把注释整段删掉再扫：T3 的注释写在规则之间，扫描时会被算进下一条规则的
   * 「选择器」里；一旦那条规则被过滤掉，注释收尾符就孤立了 —— 产物直接是非法 CSS
   * （Lightning 报 "Expected identifier in class selector, got WhiteSpace"）。
   */
  const rules = topLevelRules(index.replace(/\/\*[\s\S]*?\*\//gu, ""))
    .filter((rule) => rule.selector.includes("chat-markdown"))
    // 主题编辑器那几条只认 T3 自己的 html[data-theme-id]，PiForge 没有这个属性。
    .filter((rule) => !rule.selector.includes("data-theme-id"))
    .filter((rule) => !IRRELEVANT.test(rule.selector))
    // 嵌套（`&`）不搬：这不是 Tailwind 的入口文件，展平成本不值。
    .filter((rule) => !/(^|[^&])&/u.test(rule.body.replace(/[\w-]&[\w-]/gu, "")))
    .map((rule) => {
      // 先整体替换 :is(...) 组合，再落到单条 .chat-markdown —— 顺序反了会把 :is 拆碎。
      const normalized = rule.selector
        .replace(/:is\(\s*\.chat-markdown\s*,\s*\.composer-tiptap\s*\)/gu, ".t3-markdown")
        .replace(/\.chat-markdown/gu, ".t3-markdown");
      const selector = splitSelectors(normalized)
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && !part.includes("composer-tiptap"))
        .join(",\n");
      const body = rule.body
        .replace(/var\(--contrast-([a-z0-9-]+)\)/gu, "var(--$1)")
        .replace(/\n\s*\n/gu, "\n");
      return { selector, body };
    })
    .filter((rule) => rule.selector.length > 0);

  if (rules.length === 0) throw new Error("没抽到 T3 的 markdown 排版规则");
  return rules.map((rule) => `${rule.selector} {${rule.body}}`).join("\n\n");
}

/**
 * T3 的字体栈（`@theme` 块，不在 :root 里）。搬过来而不是沿用 PiForge 的 Inter：
 * 行高、字形宽度、等宽字体都直接影响排版观感，字体不对「一比一」就不成立。
 */
const fontBlock = (() => {
  const at = index.indexOf("--font-sans:");
  if (at === -1) throw new Error("找不到 T3 的字体令牌");
  const end = index.indexOf("}", at);
  const block = index.slice(at, end);
  const sans = block.match(/--font-sans:\s*([\s\S]*?);/u)?.[1]?.trim();
  const mono = block.match(/--font-mono:\s*([\s\S]*?);/u)?.[1]?.trim();
  if (!sans || !mono) throw new Error("字体令牌没取全");
  return { sans, mono };
})();

/**
 * T3 的 context chip 强调色（`lib/contextChipAccents.ts`）。
 * 运行时由它的主题引擎写成 `--context-chip-*` 变量；这里把同一张表直接变成 CSS 变量，
 * 免得"我自己挑一个蓝色"。
 */
function contextChipVars() {
  const source = readFileSync(path.join(T3_ROOT, "lib/contextChipAccents.ts"), "utf8");
  const entries = [...source.matchAll(/^\s{2}"?([a-z-]+)"?:\s*"(oklch\([^"]+\))",?$/gmu)];
  if (entries.length === 0) throw new Error("没解析到 context chip 强调色");
  return entries
    .map(([, kind, color]) => `  --context-chip-${kind}: ${color};`)
    .join("\n");
}

const controlRadius = index.match(/--control-radius:\s*([^;]+);/)?.[1]?.trim();
if (!controlRadius) throw new Error("找不到 --control-radius");

const out = `/* 由 scripts/port-t3-theme.mjs 生成，禁止手改。来源：T3 Code（MIT © 2026 T3 Tools Inc.）
 * ${SRC}
 *
 * 只在 <div data-t3> 子树内生效：PiForge 的 :root / :root[data-theme="dark"] 不受影响。
 * 对应的 @theme inline 映射（把 T3 的类名接上这些原始变量）在 app/globals.css 末尾。 */

[data-t3] {
${light}

  /* T3 自己的调色板，PiForge 没有这个名字。 */
  --color-zinc-25: oklch(99.2% 0 0);

  /* composer 版面 / 玻璃层：T3 的 ComposerSurface 直接用这几个变量。 */
  --chat-content-max-width: 46rem;
  --glass-opacity: 80%;
  --glass-blur: 12px;
  --glass-saturation: 1.14;
  --appearance-contrast-border-boost: 0%;
  --spacing-composer-seam: calc(var(--spacing) * 4 - 1px);

  /* T3 的字体与 chip 强调色（原样取自其 @theme 与 lib/contextChipAccents.ts）。 */
  --font-sans: ${fontBlock.sans};
  --font-mono: ${fontBlock.mono};
${contextChipVars()}

  /* 与 PiForge 撞名的 5 个令牌：只在子树内换成 T3 的值，避免改到老界面。 */
  --color-accent: var(--accent);
  --color-border: var(--border);
  --color-info: var(--info);
  --color-success: var(--success);
  --color-warning: var(--warning);

  /* T3 的圆角由 --radius 派生。放在子树里，PiForge 的 rounded-* 保持原值。 */
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
  --radius-2xl: calc(var(--radius) + 8px);
  --radius-3xl: calc(var(--radius) + 12px);
  --control-radius: ${controlRadius};
}

:root[data-theme="dark"] [data-t3] {
${dark}

  /* 夜晚的玻璃层：T3 在 @variant dark 里改这三个（见其 index.css 的 :root 块）。 */
  --glass-blur: 16px;
  --glass-saturation: 1.08;
}
`;

writeFileSync(
  OUT,
  `${out}
/* T3 的 markdown 排版（.chat-markdown → .t3-markdown）。用法：给正文容器加上 .t3-markdown。 */
${markdownRules()}

/* 工具展开体的词法着色（lib/t3/highlight.ts）。
   颜色是 GitHub 那套（T3 的 shiki 主题就是同一族），明暗两档写成 light-dark，
   和文字一起变。只给类别上色，具体文本由 tokenizer 决定。 */
[data-t3] [data-code-token] {
  color: inherit;
}
/* 类别照 shiki 的 GitHub 主题（T3 的代码主题就是这一族），明暗两档。 */
[data-t3] [data-code-token="keyword"] { color: light-dark(#cf222e, #ff7b72); }
[data-t3] [data-code-token="constant"] { color: light-dark(#0550ae, #79c0ff); }
[data-t3] [data-code-token="string"] { color: light-dark(#0a3069, #a5d6ff); }
[data-t3] [data-code-token="escape"] { color: light-dark(#0550ae, #79c0ff); }
[data-t3] [data-code-token="comment"] { color: light-dark(#6e7781, #8b949e); font-style: italic; }
[data-t3] [data-code-token="number"] { color: light-dark(#0550ae, #79c0ff); }
[data-t3] [data-code-token="function"] { color: light-dark(#8250df, #d2a8ff); }
[data-t3] [data-code-token="builtin"] { color: light-dark(#0550ae, #79c0ff); }
[data-t3] [data-code-token="property"] { color: light-dark(#0550ae, #79c0ff); }
[data-t3] [data-code-token="variable"] { color: light-dark(#953800, #ffa657); }
[data-t3] [data-code-token="type"] { color: light-dark(#953800, #ffa657); }
[data-t3] [data-code-token="flag"] { color: light-dark(#8250df, #d2a8ff); }
[data-t3] [data-code-token="path"] { color: light-dark(#0a3069, #a5d6ff); }
[data-t3] [data-code-token="operator"] { color: light-dark(#cf222e, #ff7b72); }

/* T3 内核时整个外壳换成 T3 的配色（\`lib/ui-kernel.ts\` 把 data-ui-kernel 写到 <html>）。
   只换 PiForge 的语义色，不动 T3 自己的调色板：后者仍只在 [data-t3] 子树里生效。 */
${shellBlock(lightMap, ':root[data-ui-kernel="t3"]')}

${shellBlock(darkMap, ':root[data-theme="dark"][data-ui-kernel="t3"]', lightMap)}
`,
);
console.log(`wrote app/t3.css (${out.split("\n").length} 行) from ${SRC}`);
