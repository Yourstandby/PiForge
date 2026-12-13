#!/usr/bin/env node
/**
 * 把 T3 Code 的 UI 基元（components/ui/**）成批搬进 `components/t3/ui/`。
 *
 * 为什么要脚本：62 个文件、每个 1-6 条 import，手抄一遍必然漏改（漏一个 `~/lib/utils`
 * 就是一条 tsc 报错，来回几十轮）。脚本做三件纯机械的事，人工只做「哪些配件要一起搬」的决策：
 *   1. 重写别名：`~/lib/utils` → `@/lib/t3/cn`、`~/components/ui/x` → `@/components/t3/ui/x`；
 *   2. 补 `"use client"`：T3 是 Vite SPA，Next 的 App Router 里用 hook 的模块必须自己声明；
 *   3. 挡掉搬不过来的文件：import 了 gt-react（T3 的 i18n）、@t3tools/*（T3 的 contracts）、
 *      effect、@pierre/*、@daypicker/* 或 T3 的 hooks 的，整文件跳过并在末尾列出原因。
 *
 * 跳过不是失败：那些文件要么依赖 T3 的运行时，要么只是把 PiForge 已有组件换个写法，
 * 后面按需重写比搬运更快。真正的判据是脚本跑完 `npx tsc --noEmit` 还绿。
 *
 * 用法：node scripts/port-t3-ui.mjs [T3 源码根]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const T3_ROOT = process.argv[2] ?? "D:/Pi/t3code/apps/web/src";
const SRC_UI = path.join(T3_ROOT, "components/ui");
const SRC_LIB = path.join(T3_ROOT, "lib");
const DEST_UI = path.resolve("components/t3/ui");
const DEST_LIB = path.resolve("lib/t3");

/** 可以一起搬的 lib 小工具（自身只依赖 react/react-dom）。 */
const PORTABLE_LIB = new Set(["observeResize", "safePolygon", "visibleAnimation"]);

/** PiForge 自己写的替身，不从 T3 拷（别名照旧，实现不同）。 */
const LOCAL_LIB = new Set(["windowControlsOverlay"]);

/**
 * chat 目录里可以**原样**搬的文件：只依赖 react / base-ui / lucide / 已搬的 ui 基元。
 * 其余 chat 组件绑着 T3 的 store / contracts / Effect atom，按需重写更快（比如行组件）。
 */
const CHAT_FILES = ["WorkLog.tsx", "ComposerSurface.tsx", "ComposerBanner.tsx", "ComposerBannerStack.tsx"];
const SRC_CHAT = path.join(T3_ROOT, "components/chat");
const DEST_CHAT = path.resolve("components/t3/chat");

/** chat → ui 的相对引用要跨目录重指（../ui/x → @/components/t3/ui/x）。 */
function rewriteChat(spec) {
  if (spec.startsWith("../ui/")) return `@/components/t3/ui/${spec.slice("../ui/".length)}`;
  return rewrite(spec);
}

/** 出现任一前缀 = 这个文件搬不动，跳过。 */
const BLOCKED = [
  "@t3tools/",
  "effect/",
  "@pierre/",
  "@daypicker/",
  "vite-plus",
  "../../../test/",
  "~/env",
  "~/hooks/",
  "~/i18n/",
  "~/i/",
  "~/thread/",
  "~/confirm/",
  "~/composer/",
];

const IMPORT_RE = /(?:from|import)\s+"([^"]+)"/gu;

function specifiers(code) {
  return [...code.matchAll(IMPORT_RE)].map((m) => m[1]);
}

function rewrite(spec) {
  if (spec === "~/lib/utils" || spec === "../lib/utils" || spec === "../../lib/utils")
    return "@/lib/t3/cn";
  if (spec.startsWith("~/components/ui/")) return `@/components/t3/ui/${spec.slice("~/components/ui/".length)}`;
  if (spec.startsWith("~/lib/")) return `@/lib/t3/${spec.slice("~/lib/".length)}`;
  return spec;
}

/** 返回跳过原因，可搬则返回 null。 */
function blockReason(specs) {
  for (const spec of specs) {
    const hit = BLOCKED.find((prefix) => spec.startsWith(prefix));
    if (hit) return `${spec}（命中 ${hit}）`;
    if (spec.startsWith("~/lib/")) {
      const name = spec.slice("~/lib/".length);
      if (name !== "utils" && !PORTABLE_LIB.has(name) && !LOCAL_LIB.has(name))
        return `${spec}（未列入可搬 helper）`;
    }
  }
  return null;
}

/**
 * 剥掉 T3 的 i18n 层（gt-react）。它只做两件事：`useGT()` 拿翻译函数、`<T>` 包一段文案。
 * 所以 `gt`…`` → 普通模板字符串、`<T>` 去掉即可；剥不干净的（残留 `useGT` / `<T>`）
 * 宁可整文件跳过，也不要让半个翻译层混进来。
 */
function stripI18n(code) {
  let out = code
    .split("\n")
    .filter((line) => !/^\s*import\s+\{[^}]*\}\s+from\s+"gt-react";\s*$/.test(line))
    .filter((line) => !/^\s*const\s+gt\s*=\s*useGT\(\);\s*$/.test(line))
    .join("\n");
  out = out.replace(/(?<![\w.])gt\([^)]*\)`/gu, "`");
  out = out.replace(/(?<![\w.])gt`/gu, "`");
  return out;
}

function port(srcFile, destFile) {
  const code = readFileSync(srcFile, "utf8");
  const specs = specifiers(code);
  const reason = blockReason(specs);
  if (reason) return reason;

  let out = stripI18n(code.replace(IMPORT_RE, (whole, spec) => whole.replace(spec, rewrite(spec))));
  if (/\buseGT\b|<\/T>/.test(out)) return "i18n 剥不干净（残留 useGT / </T>）";
  // 跑出 ui 目录的相对 import = T3 应用自己的组件（T3Wordmark / AnimatedHeight 之类），不搬。
  const escaped = specifiers(out).find((spec) => spec.startsWith("../"));
  if (escaped) return `${escaped}（T3 应用内组件，不在 ui 目录）`;
  // 已经声明过就不重复（个别文件自己写了指令）。
  if (!/^["']use client["'];/.test(out)) out = `"use client";\n\n${out}`;
  writeFileSync(destFile, out, "utf8");
  return null;
}

mkdirSync(DEST_UI, { recursive: true });
mkdirSync(DEST_LIB, { recursive: true });

const files = readdirSync(SRC_UI).filter(
  (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
);

const skipped = [];
let copied = 0;
const copiedNames = new Set();
for (const name of files) {
  const reason = port(path.join(SRC_UI, name), path.join(DEST_UI, name));
  if (reason) skipped.push(`${name}  ←  ${reason}`);
  else {
    copied += 1;
    copiedNames.add(name.replace(/\.tsx?$/u, ""));
  }
}

/**
 * 第二谏：同一目录里的兄弟文件没搬（比如 toast 跳过了），引它的文件就是悬空的。
 * 早反馈在脚本里，比让 tsc 报十行更有用。
 */
for (const name of [...copiedNames]) {
  const file = path.join(DEST_UI, `${name}.tsx`);
  const code = readFileSync(existsSync(file) ? file : path.join(DEST_UI, `${name}.ts`), "utf8");
  const dangling = specifiers(code)
    .filter((spec) => spec.startsWith("./"))
    .map((spec) => spec.slice(2))
    .find((slug) => !copiedNames.has(slug));
  if (!dangling) continue;
  rmSync(path.join(DEST_UI, `${name}.tsx`), { force: true });
  rmSync(path.join(DEST_UI, `${name}.ts`), { force: true });
  copiedNames.delete(name);
  copied -= 1;
  skipped.push(`${name}  ←  兄弟模块 ./${dangling} 没搬`);
}

const libCopied = [];
for (const name of PORTABLE_LIB) {
  const src = path.join(SRC_LIB, `${name}.ts`);
  const reason = port(src, path.join(DEST_LIB, `${name}.ts`));
  if (reason) skipped.push(`lib/${name}.ts  ←  ${reason}`);
  else libCopied.push(`lib/t3/${name}.ts`);
}

mkdirSync(DEST_CHAT, { recursive: true });
const chatCopied = [];
for (const name of CHAT_FILES) {
  const code = readFileSync(path.join(SRC_CHAT, name), "utf8");
  const specs = specifiers(code);
  const i18nLeft = stripI18n(code.replace(IMPORT_RE, (whole, spec) => whole.replace(spec, rewriteChat(spec))));
  if (/\buseGT\b|<\/T>/.test(i18nLeft)) {
    skipped.push(`chat/${name}  ←  i18n 剥不干净`);
    continue;
  }
  const out = /^["']use client["'];/.test(i18nLeft) ? i18nLeft : `"use client";\n\n${i18nLeft}`;
  writeFileSync(path.join(DEST_CHAT, name), out, "utf8");
  chatCopied.push(`chat/${name}`);
  void specs;
}

console.log(`ported ${copied}/${files.length} ui files → components/t3/ui`);
if (libCopied.length > 0) console.log(`ported lib: ${libCopied.join(", ")}`);
if (chatCopied.length > 0) console.log(`ported chat: ${chatCopied.join(", ")}`);
if (skipped.length > 0) {
  console.log(`\nskipped ${skipped.length}（依赖 T3 运行时，按需重写）:`);
  for (const line of skipped) console.log(`  ${line}`);
}
