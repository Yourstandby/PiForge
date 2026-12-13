import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const t3Css = read("../../app/t3.css");
const globals = read("../../app/globals.css");
const button = read("./ui/button.tsx");
const cn = read("../../lib/t3/cn.ts");

/**
 * T3 移植层的地基只有一条规矩：**T3 的令牌不许溢出到 [data-t3] 之外**。
 * 一旦 `--color-border` 之类在 @theme 里被改写成 T3 的值，PiForge 老界面的边框、
 * 强调色、日夜映射表会一起变 —— 那种 bug 分散在几千行 CSS 里，几乎没法回查。
 */
test("令牌只在 [data-t3] 子树内生效，夜晚走 PiForge 的 data-theme", () => {
  assert.match(t3Css, /^\[data-t3\] \{/m);
  assert.match(t3Css, /^:root\[data-theme="dark"\] \[data-t3\] \{/m);
  // 浅色与夜晚两套都必须有 --background，否则某一侧等于没移植。
  const blocks = t3Css.split(/:root\[data-theme="dark"\] \[data-t3\] \{/);
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.match(block, /--background:/);
});

test("PiForge 的 :root 不被改：撞名的 5 个令牌改在子树里", () => {
  const t3Theme = globals.slice(globals.indexOf("T3 Code 移植层"));
  assert.ok(t3Theme.length > 0, "globals.css 里找不到 T3 的 @theme inline 段");
  for (const name of ["accent", "border", "info", "success", "warning"]) {
    assert.doesNotMatch(t3Theme, new RegExp(`--color-${name}:`));
    assert.match(t3Css, new RegExp(`--color-${name}: var\\(--${name}\\);`));
  }
  assert.match(t3Theme, /--color-primary: var\(--primary\);/);
  // 圆角同理：PiForge 的 rounded-* 不能被 T3 的 --radius 派生表盖掉。
  assert.doesNotMatch(t3Theme, /--radius-md:/);
  assert.match(t3Css, /--radius-md: calc\(var\(--radius\) - 2px\);/);
});

test("移植的组件用 T3 的 cn，且能进 Next 客户端", () => {
  assert.match(button, /^"use client";/);
  assert.match(button, /from "@\/lib\/t3\/cn"/);
  assert.doesNotMatch(button, /from "~\/lib\/utils"/);
  assert.match(cn, /extendTailwindMerge/);
});

/**
 * 批量搬运的守门：`scripts/port-t3-ui.mjs` 跑完后，这四条任何一条红了都说明
 * 有文件漏了改写（漏一条就是一个 tsc 报错或一个 Next 的 server/client 报错）。
 */
test("搬过来的 ui 基元都是干净的客户端模块", () => {
  const dir = new URL("./ui/", import.meta.url);
  const files = readdirSync(dir).filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name));
  assert.ok(files.length >= 40, `只搬到 ${files.length} 个基元，数量不对`);
  for (const name of files) {
    const code = readFileSync(new URL(name, dir), "utf8");
    assert.match(code, /^"use client";/, `${name} 缺 "use client"`);
    assert.doesNotMatch(code, /from "~\/|@t3tools\/|gt-react|@legendapp\//, `${name} 还留着 T3 的 import`);
    assert.doesNotMatch(code, /from "\.\.\//, `${name} 引用了 ui 目录外的相对路径`);
  }
});

test("搬过来的 chat 骨架也干净：不跨目录引 ui、不留 T3 的 import", () => {
  const dir = new URL("./chat/", import.meta.url);
  const files = readdirSync(dir).filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name));
  assert.ok(files.length >= 6, `只搬到 ${files.length} 个 chat 文件`);
  for (const name of files) {
    const code = readFileSync(new URL(name, dir), "utf8");
    assert.match(code, /^"use client";/, `${name} 缺 "use client"`);
    assert.doesNotMatch(code, /from "\.\.\/ui\/|from "~\/|@t3tools\//, `${name} 还留着搬之前就有的 import`);
  }
});

test("正文用 T3 自己的 markdown 排版，不是 PiForge 的 .markdown-body", () => {
  const timeline = readFileSync(new URL("./chat/T3Timeline.tsx", import.meta.url), "utf8");
  assert.match(timeline, /className="t3-markdown min-w-0"/);
  // 注释里提到 PiForge 的类名没关系，className 里不许出现。
  assert.doesNotMatch(timeline, /className="[^"]*\bmarkdown-body\b/);
  // 排版规则必须真的从 T3 抽过来了（标题字号、行内 code chip 两个标志性规则）。
  assert.match(t3Css, /\.t3-markdown h2 \{\n  font-size: 1\.125rem;/);
  assert.match(t3Css, /\.t3-markdown :not\(pre\) > code \{/);
  // 不能把 T3 输入框那套（tiptap）漏进来。
  assert.doesNotMatch(t3Css, /composer-tiptap|data-theme-id/);
});

test("dark: 变体跟着 data-theme 走，不跟操作系统", () => {
  // 搬过来的 T3 组件全程用 dark: 前缀；PiForge 的夜晚模式是 <html data-theme="dark">。
  // 少了这个覆盖，用户选浅色而系统深色时，一半组件会是黑的。
  assert.match(globals, /@custom-variant dark \(&:is\(\[data-theme="dark"\], \[data-theme="dark"\] \*\)\)/);
});

test("行组件吃的是适配层的类型，不是 T3 的 contracts", () => {
  const timeline = readFileSync(new URL("./chat/T3Timeline.tsx", import.meta.url), "utf8");
  assert.match(timeline, /from "@\/lib\/t3\/adapter"/);
  assert.match(timeline, /T3TimelineRow/);
  // 注释里提到 T3 的运行时没关系，import 里不许出现才是这条要守的。
  assert.doesNotMatch(timeline, /from "@t3tools\/|from "[^"]*client-runtime/);
});

/**
 * 内核开关：默认必须是 PiForge。
 * 走偏的后果不是「样式不对」，而是所有人打开就换了界面 —— 所以默认值、SSR 快照、
 * 分支条件这三处都钉住。
 */
test("内核默认 piforge，t3 由 localStorage 决定", () => {
  const kernel = readFileSync(new URL("../../lib/ui-kernel.ts", import.meta.url), "utf8");
  assert.match(kernel, /UI_KERNEL_STORAGE_KEY = "pi-ui-kernel"/);
  assert.match(kernel, /=== "t3" \? "t3" : "piforge"/);
  // SSR 快照恒为 piforge：首屏不能因为内核不同而和水合结果不一致。
  assert.match(kernel, /useSyncExternalStore\(subscribe, readStoredKernel, \(\) => "piforge" as const\)/);
});

test("会话区按内核整块换渲染，不是塞进原布局里", () => {
  const surface = readFileSync(new URL("../../components/ChatSurface.tsx", import.meta.url), "utf8");
  assert.match(surface, /const uiKernel = useUiKernel\(\);/);
  assert.match(surface, /if \(uiKernel === "t3"\) \{/);
  assert.match(surface, /<T3SessionView/);
  // 数据源必须还是原来那一份，否则两套内核看到的历史会不一样。
  assert.match(surface, /messages=\{chat\.messages\}/);
  assert.match(surface, /void chat\.handleSend\(outgoing\.text, images\)/);
});

test("设置里能切，且两边文案都齐", () => {
  const modal = readFileSync(
    new URL("../../components/GeneralSettingsModal.tsx", import.meta.url),
    "utf8",
  );
  assert.match(modal, /saveKernelPreference\(value\)/);
  assert.match(modal, /t\("settings.display.kernel"\)/);
  const dict = readFileSync(new URL("../../lib/i18n/dictionaries.ts", import.meta.url), "utf8");
  for (const key of ["settings.display.kernel", "settings.display.kernelHint", "settings.kernel.t3"]) {
    assert.equal(dict.split(`"${key}":`).length - 1, 2, `${key} 应该在两种语言里各有一条`);
  }
});

/**
 * 内核切到 T3 时，外壳配色也得跟着换 —— 否则会话区是 T3 的浅色、左栏还是 PiForge 的
 * 蓝灰，一眼就看出是两块拼起来的。
 */
test("T3 内核时外壳配色有映射，且不夺走 T3 自己的调色板", () => {
  const css = readFileSync(new URL("../../app/t3.css", import.meta.url), "utf8");
  assert.match(css, /^:root\[data-ui-kernel="t3"\] \{/m);
  assert.match(css, /^:root\[data-theme="dark"\]\[data-ui-kernel="t3"\] \{/m);
  // 外壳侧只改 PiForge 的语义色名：
  for (const name of ["--bg", "--bg-panel", "--text", "--text-muted", "--accent", "--danger"]) {
    assert.match(css, new RegExp(`\\n  ${name}: `), `外壳映射缺 ${name}`);
  }
  // 而 T3 自己的 `--accent`（hover 底色）仍只在 data-t3 子树里被改写成 v(--accent)：
  const scoped = css.slice(css.indexOf("[data-t3] {"), css.indexOf(":root[data-theme=\"dark\"] [data-t3]"));
  assert.match(scoped, /--color-accent: var\(--accent\);/);
});

test("内核属性在首屏就有，刷新不闪一下旧配色", () => {
  const layout = readFileSync(new URL("../../app/layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /r\.dataset\.uiKernel=localStorage\.getItem\("pi-ui-kernel"\)==="t3"\?"t3":"piforge";/);
  const kernel = readFileSync(new URL("../../lib/ui-kernel.ts", import.meta.url), "utf8");
  assert.match(kernel, /export function applyKernel/);
  assert.match(kernel, /document\.documentElement\.dataset\.uiKernel = kernel;/);
});

test("行内代码先判定再渲染，非文件不会被吞掉", () => {
  const timeline = readFileSync(new URL("./chat/T3Timeline.tsx", import.meta.url), "utf8");
  // 必须是「先问 resolveFileRef 再决定」，不能靠 React 元素判真 —— 元素永远为真，
  // 那样 `useState` 这种词会在正文里直接消失（实现时真踩到过）。
  assert.match(timeline, /if \(text && resolveFileRef\(text, cwd\)\) return <FileRefChip/);
  assert.match(timeline, /return <code>\{children\}<\/code>;/);
  // chip 的点击必须走 onOpenFile（和文件树、侧栏点开同一条路径）。
  const chip = readFileSync(new URL("./chat/FileRefChip.tsx", import.meta.url), "utf8");
  assert.match(chip, /onClick=\{\(\) => onOpenFile\(resolved, name, line\)\}/);
  assert.match(chip, /<T3FileIcon name=\{name\} \/>/, "chip 的图标走彩色那份");
  // chip 的类名是 T3 `ContextChip` 的原样（kind=mention 的强调色变量），不是我编的灰底药丸。
  assert.match(chip, /\[--context-chip-accent:var\(--context-chip-mention\)\]/);
  assert.match(chip, /text-\(--context-chip-ink\)/);
  assert.doesNotMatch(chip, /t3-file-chip/);
});

test("文件图标用 T3 那套 sprite，且颜色跟主题一起变", () => {
  const chip = readFileSync(new URL("./chat/FileRefChip.tsx", import.meta.url), "utf8");
  assert.match(chip, /<T3FileIcon name=\{name\} \/>/);
  assert.doesNotMatch(chip, /getFileIcon/, "别退回文件树那套单色图标");

  const icons = readFileSync(new URL("./chat/T3FileIcon.tsx", import.meta.url), "utf8");
  // 图标本体来自 @pierre/trees 的 sprite（<use href="#symbol">），不是自己画的 lucide。
  assert.match(icons, /resolvePierreIconForEntry/);
  assert.match(icons, /<use href=\{\`#\$\{icon\.name\}\`\} \/>/);
  // 颜色必须给明暗两档：写死一档会让夜晚模式里的图标亮得刺眼。
  assert.match(icons, /export function fileIconColor/);
  // 字体与 chip 强调色必须来自生成物（T3 源码），不能在这里另写一份。
  assert.match(t3Css, /--context-chip-mention: oklch\(0\.62 0\.11 215\)/);
  assert.match(t3Css, /--font-mono:\s*ui-monospace, "SF Mono"/);
  assert.match(icons, /return \`light-dark\(\$\{light\}, \$\{dark\}\)\`;/);
  assert.match(icons, /default: \["#84848a", "#adadb1"\]/);

  const pierre = readFileSync(new URL("../../lib/t3/pierre-icons.ts", import.meta.url), "utf8");
  assert.match(pierre, /createFileTreeIconResolver/);
  assert.match(pierre, /ensurePierreIconSprite/);
  // 不能把 T3 的包依赖带进来（import 里出现才是问题，注释里提到无所谓）。
  assert.doesNotMatch(pierre, /from "@t3tools\//);
});

test("「Worked for …」是回合折叠标题，不是工具分组标题（照 T3 的 turn-fold）", () => {
  // 逻辑在 lib/t3/turn-fold.ts：一个回合一条、落定后才折、只留最后一条正文。
  const fold = readFileSync(new URL("../../lib/t3/turn-fold.ts", import.meta.url), "utf8");
  assert.match(fold, /const summary = total \? \`Worked for \$\{total\}\` : "Worked";|label: durationMs > 0 \? \`Worked for \$\{formatDuration\(durationMs\)\}\` : "Worked"/);
  assert.match(fold, /const stillRunning = isLastTurn && \(turnIsStreaming\(turn\) \|\| Boolean\(options\.agentRunning\)\);/);
  assert.match(fold, /kind: "turn-fold"/);

  // 视觉照 T3 的 TurnFoldTimelineRow：border-b border-border/60 + 右侧时间 + 上下箭头。
  const timeline = readFileSync(new URL("./chat/T3Timeline.tsx", import.meta.url), "utf8");
  assert.match(timeline, /className="border-b border-border\/60 pt-1 pb-2 pe-0\.5"/);
  assert.match(timeline, /<ChevronDownIcon className="size-3\.5" \/>/);
  assert.match(timeline, /text-muted-foreground tabular-nums/);

  // 工具分组本身不许再自带标题（这是上一版的错）。
  assert.doesNotMatch(timeline, /const summary = total \?/);
});


test("工具展开体带颜色、思考段用手写的图标", () => {
  const body = readFileSync(new URL("./chat/T3ToolBody.tsx", import.meta.url), "utf8");
  assert.match(body, /tokenizeCode\(/);
  assert.match(body, /splitEscapes\(token\)/, "字符串里的转义要单独上色");
  assert.match(body, /data-code-token=\{token\.kind\}/);
  // 颜色只在 CSS 里定义（明暗两档），组件不写死色值。
  assert.doesNotMatch(body, /#[0-9a-f]{6}/i);

  const icons = readFileSync(new URL("./chat/ThinkingIcon.tsx", import.meta.url), "utf8");
  assert.match(icons, /<svg/);
  assert.match(icons, /strokeDasharray/);
  assert.match(icons, /currentColor/);
  // 不允许悄悄换成图标包里的组件。
  assert.doesNotMatch(icons, /lucide-react/);

  // 渲染路径：思考段必须用 ThinkingIcon（不是空白，也不是扳手）。
  const timeline = readFileSync(new URL("./chat/T3Timeline.tsx", import.meta.url), "utf8");
  assert.match(timeline, /if \(entry\.kind === "thought"\) \{\s*\n\s*return <ThinkingIcon/);

  // 着色类别要够细（T3 的 shiki 观感）：关键字/常量/字符串/转义/注释/数字/函数/
  // 内建/属性/变量/类型/flag/路径/运算符，颜色全部来自生成物。
  for (const kind of [
    "keyword", "constant", "string", "escape", "comment", "number", "function",
    "builtin", "property", "variable", "type", "flag", "path", "operator",
  ]) {
    assert.match(t3Css, new RegExp(`\\[data-code-token="${kind}"\\] \\{ color: light-dark\\(`), `${kind} 缺颜色`);
  }
  assert.match(t3Css, /\[data-code-token="keyword"\] \{ color: light-dark\(#cf222e, #ff7b72\); \}/);
});
