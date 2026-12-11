import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import postcss from "postcss";

/* postcss 在 ESM 下有两套 d.ts（Root_ / Root），这里只做结构遍历，
   不依赖静态类型，避免为类型兼容写一堆没意义的转换。 */
/* eslint-disable @typescript-eslint/no-explicit-any */

/** postcss 的 ESM 类型在 d.ts 里有两套（Root_ / Root），测试不依赖静态类型。 */
const parseCss = (css: string): any => postcss.parse(css);

/**
 * 协作页与设计稿的一致性守卫。
 *
 * 为什么要有这组测试：上一轮「UI 跟设计稿对不上」不是某一条样式写错，而是
 * 三件事同时发生 —— globals 里留着一份设计稿旧快照（双份定义，权重高的赢）、
 * 迁移脚本手写括号扫描把 @keyframes 帧选择器也加了前缀（整组动画被丢弃）、
 * 补丁样式散落在 globals 里没有登记（没人知道哪些是有意偏离）。
 * 三条都只在浏览器里才看得出来，所以这里把「能机械检查的」全部搬到 CI。
 */

const read = (p: string) => readFileSync(p, "utf8");
const designCss = read("app/collab-design.css");
const patchCss = read("app/collab-patches.css");
const globalsCss = read("app/globals.css");
const designJsx = read("PiForge_UI/App.jsx");

const isKeyframeSel = (rule: any) => {
  for (let p = rule.parent; p; p = (p as any).parent) {
    if (p.type === "atrule" && /keyframes$/i.test((p as any).name)) return true;
  }
  return false;
};
/** 从 App.jsx 抠出 const CSS = `...` 的模板串（与 port 脚本同一手法）。 */
const cssOfJsx = (src: string) => {
  const marker = "const CSS = `";
  const start = src.indexOf(marker);
  assert.ok(start >= 0, "App.jsx 里找不到 const CSS");
  let i = start + marker.length;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") { out += ch + src[i + 1]; i += 2; continue; }
    if (ch === "`") break;
    out += ch;
    i++;
  }
  return out;
};

/** 实现侧源码：协作组件 + 挂它的页面（workspace-root 挂在更外层）。 */
const componentSource = () => {
  const out: string[] = [];
  for (const dir of ["components/collab", "components", "app"]) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".tsx") && !f.endsWith(".ts")) continue;
      try { out.push(read(dir + "/" + f)); } catch { /* 子目录跳过 */ }
    }
  }
  return out.join("\n");
};

const rulesOf = (css: string) => {
  const out: any[] = [];
  parseCss(css).walkRules((r: any) => { if (!isKeyframeSel(r)) out.push(r); });
  return out;
};

test("globals.css 里不再有任何协作页规则（双份定义是「改了设计稿不生效」的根因）", () => {
  assert.equal(/.pf-collab/.test(globalsCss), false);
});

test("设计稿样式：括号平衡、无 ..pf-collab、无孤立点行", () => {
  const braces = (designCss.match(/{/g) ?? []).length - (designCss.match(/}/g) ?? []).length;
  assert.equal(braces, 0, "括号不平衡：" + braces);
  assert.equal(designCss.includes("..pf-collab"), false);
  assert.equal(/^\s*\.\s*$/m.test(designCss), false, "有孤立的 . 行");
});

test("设计稿样式：@keyframes 与源一致，帧内选择器不带前缀（动画失效的元凶）", () => {
  const names = (css: string) => {
    const out: string[] = [];
    parseCss(css).walkAtRules((at: any) => { if (/keyframes$/i.test(at.name)) out.push(at.params); });
    return out;
  };
  const src = names(cssOfJsx(designJsx));
  assert.deepEqual(names(designCss), src, "keyframes 数量或名字与 App.jsx 不一致");
  assert.ok(src.length >= 7, "keyframes 只有 " + src.length + " 组，缺了就是被脚本削平了");
  for (const r of rulesOf(designCss)) {
    for (const s of r.selector.split(",")) {
      assert.ok(s.trim().startsWith(".pf-collab"), "选择器没带作用域前缀：" + s.trim());
    }
  }
});

test("补丁层：每条规则都提权为 .pf-collab.pf-collab（否则压不过设计稿的 3 类选择器）", () => {
  for (const r of rulesOf(patchCss)) {
    for (const s of r.selector.split(",")) {
      const sel = s.trim();
      if (!sel.startsWith(".pf-collab")) continue; // .dr-task 这类给 portal 用的全局类
      assert.ok(sel.startsWith(".pf-collab.pf-collab"), "补丁没提权：" + sel);
    }
  }
});

/** 补丁层里与设计稿同属性不同值的声明，必须在文件头 DEVIATIONS 表里登记。 */
test("补丁层：每条偏离设计稿的声明都有登记，不允许悄悄分叉", () => {
  const head = patchCss.slice(0, patchCss.indexOf("*/"));
  const hoist = (sel: string) => sel.split(",").map((s) => s.trim().replace(/\.pf-collab\.pf-collab/g, ".pf-collab")).join(", ");

  const designProps = new Map<string, Map<string, string>>();
  for (const r of rulesOf(designCss)) {
    for (const s of r.selector.split(",")) {
      const m = designProps.get(s.trim()) ?? new Map<string, string>();
      r.walkDecls((d: any) => { m.set(d.prop, d.value); });
      designProps.set(s.trim(), m);
    }
  }

  const unlogged: string[] = [];
  for (const r of rulesOf(patchCss)) {
    for (const sel of hoist(r.selector).split(",")) {
      const theirs = designProps.get(sel.trim());
      if (!theirs) continue; // 设计稿没有这个选择器：纯新增，不需要登记
      r.walkDecls((d: any) => {
        const v = theirs.get(d.prop);
        if (v === undefined || v === d.value) return;
        const key = d.prop + ": " + d.value;
        if (!head.includes(key)) unlogged.push(sel.trim() + " { " + d.prop + ": " + d.value + " } （设计稿: " + v + "）");
      });
    }
  }
  assert.deepEqual(unlogged, [], "这些偏离没写进 DEVIATIONS：\n" + unlogged.join("\n"));
});

/** 补丁里点名的类必须真的在被实现用到：写了一条没人挂的补丁等于没写。 */
test("补丁层：每个类名都在 components/collab 里出现（没有写给空气的样式）", () => {
  const src = componentSource();
  const classes = new Set<string>();
  for (const r of rulesOf(patchCss)) {
    for (const m of r.selector.matchAll(/\.([a-zA-Z][\w-]*)/g)) classes.add(m[1]);
  }
  classes.delete("pf-collab");
  // markdown-body 由 react-markdown 的包装层挂上，不在我们自己的组件源码里。
  const EXTERNAL = new Set(["markdown-body"]);
  const orphans = [...classes].filter((c) => !EXTERNAL.has(c) && !src.includes(c)).sort();
  assert.deepEqual(orphans, [], "这些补丁类在组件里找不到：\n" + orphans.join("\n"));
});

/**
 * 抽屉必须按设计稿做成覆盖式：面板不缩、宽度 min(366px, 94%)、点遮罩能关。
 *
 * 上一版自创了 `.board:has(> .drawer){padding-right:366px}` 让位，右栏只有
 * 360–560px 宽，节点卡被压成一条竖缝、卡片互相叠 —— 与设计稿不一致，删掉并锁死。
 */
test("抽屉按设计稿覆盖式：面板不让位、遮罩可点、宽度与设计稿一致", () => {
  assert.match(
    designCss,
    /\.pf-collab \.drawer \{[^}]*width:\s*min\(366px,\s*94%\)/,
    "抽屉宽度必须与设计稿一致：min(366px, 94%)",
  );
  assert.doesNotMatch(
    patchCss,
    /\.board:has\(> \.drawer\)[^{]*\{[^}]*padding-right:/,
    "面板不能再自创让位：设计稿是覆盖式抽屉，面板宽度不变",
  );
  assert.ok(
    componentSource().includes('"dr-scrim"'),
    "抽屉必须渲染 .dr-scrim（设计稿用它点遮罩关闭）",
  );
});

/** 设计稿的结构类（消息、正文、看板、抽屉）必须真的挂在实现上。 */
test("设计稿的核心结构类在实现里都有落点", () => {
  const src = componentSource();
  const must = ["app", "top", "split", "chat", "stream", "msg", "msg-head", "msg-body", "msg-blocks",
    "msg-text", "msg-time", "board", "board-body", "composer", "drawer", "node"];
  const missing = must.filter((c) => !src.includes(c));
  assert.deepEqual(missing, [], "这些设计稿结构类没挂上：\n" + missing.join("\n"));
});

/**
 * 灰引线保留：泳道连接线与闸门入口那段 1px 竖线是有意画的，不许在「清理」里删掉。
 *
 * 这几条线只是 --rail 上的 1px / 3px 装饰，看着像「时间轴轨道」，于是被当成冗余删过一次
 * （见 collab-patches.css 里 .msg::before 那条撤回注释）。人这次明确要求保留：
 * 以后不要再拿「没有信息量」当理由清掉它们。
 */
test("灰引线保留：泳道连接线与闸门入口竖线不许被清理", () => {
  const v2 = read("app/collab-v2.css");
  const layers: Array<[string, string]> = [["design", designCss], ["patches", patchCss], ["v2", v2]];
  const stub = (css: string, sel: string) => {
    const at = css.indexOf(sel);
    return at < 0 ? "" : css.slice(at, at + 260);
  };
  for (const [name, css] of layers) {
    assert.ok(css.includes("--rail:"), name + " 层丢了 --rail 令牌，引线会画不出来");
    assert.ok(!css.includes("--rail: transparent"), name + " 把 --rail 改成了透明");
    assert.ok(!stub(css, ".gate-slot::before").includes("content: none"), name + " 把引线的 content 清成 none");
  }
  const gateStub = stub(designCss, ".pf-collab .gate-slot::before");
  assert.ok(gateStub.includes("width: 1px"), "闸门入口那段竖线被删了");
  assert.ok(gateStub.includes("background: var(--rail)"), "闸门入口竖线不再走 --rail");
  const slotStub = stub(designCss, ".pf-collab .slot::before");
  assert.ok(slotStub.includes("var(--rail)"), "泳道连接线不再走 --rail");
});

/** 同族规则的另一半：说话中的那条引导线原来是 accent 蓝，人要求统一成灰。 */
test("引导线统一灰阶：说话中 / 流式的左侧竖线不用强调色", () => {
  const v2 = read("app/collab-v2.css");
  const streaming = v2.indexOf('[data-agent="streaming"] .msg-body');
  assert.ok(streaming > 0, "流式预览的引导线规则没了");
  assert.ok(
    v2.slice(streaming, streaming + 260).includes("border-left: 2px solid var(--rail)"),
    "流式预览的左侧竖线必须是灰的 --rail",
  );
  const at = v2.indexOf('[data-agent="streaming"] .msg-body');
  assert.ok(at > 0, "说话中的引导线规则没了");
  const rule = v2.slice(at, at + 200);
  assert.ok(rule.includes("border-left: 2px solid var(--rail)"), "左侧竖线必须是灰的 --rail");
  assert.ok(!rule.includes("var(--accent)"), "引导线不能再用强调色");
});

/** 正在跑的 agent 前头不留线（人的要求）：跑的时候不画，跑完才落一条灰线。 */
test("说话中不画引导线：working 态清掉边框与偏移", () => {
  const v2 = read("app/collab-v2.css");

  const marker = "msg[data-status=\"working\"] .msg-body {";
  const at = v2.lastIndexOf(marker);
  assert.ok(at > 0, "缺少 working 态的规则");

  const end = v2.indexOf("}", at);
  /* 取最靠后的那一条：前面「还在说」的合并规则也带 data-status="working"。 */
  assert.ok(end > at, "语句块没闭合");
  const rule = v2.slice(at, end);
  assert.ok(rule.includes("border-left: 0"), "working 态必须去掉左边线");
  /* 只清边框会把正文右移 11px：附带的内边距与负外边距必须一起归零。 */
  assert.ok(rule.includes("padding-left: 0") && rule.includes("margin-left: 0"), "引导线附带的内边距/偏移要一起清掉");
});

/** 消息前头不画 accent 竖线（人的要求）：选中与跳转高亮只留浅底。 */
test("消息前头不留竖线：选中 / 跳转只用浅底", () => {
  const v2 = read("app/collab-v2.css");
  const sel = '.pf-collab.pf-collab .msg[data-triage-focus="true"] {';
  const at = v2.indexOf(sel);
  assert.ok(at > 0, "缺少 triage-focus 覆盖：补丁层那条 inset 2px 竖线会重新露出来");
  const rule = v2.slice(at, v2.indexOf("}", at));
  assert.ok(!rule.includes("inset"), "不能再有 inset 竖条");
  assert.ok(rule.includes("box-shadow: -10px 0 0 var(--accent-soft)"), "高亮改成两侧浅底");
});
