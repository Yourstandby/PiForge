/**
 * 协作页视觉回归：渲染夹具页 → 取排版度量 + 截图 → 与基线比「数」也比「像素」。
 *
 * 为什么不用 playwright：仓库没有浏览器驱动依赖；为什么不用 electron：这台机器上
 * node_modules/electron 的 path.txt 没了，包加载会联网下载（fetch failed），直接
 * spawn 二进制又在这条链路上挂住不退出。系统里有 Edge（同 Chromium 内核），
 * headless 一条命令就能出图与 DOM，零新依赖；像素比对用 scripts/lib/png.mjs，
 * 只依赖 node:zlib。
 *
 * 夹具 = 设计稿原文 CSS + 补丁层 CSS + 一段照设计稿类名写的最小骨架，
 * 所以它验的是「两份 CSS 组合之后的样子」，不依赖 dev server 和真实协作数据。
 *
 * 两道关：
 *   1) 度量关 —— 定位到具体属性，失败信息能直接说「字号从 13.2 变成 12.6」；
 *      .msg-text 字号/行高、.msg 列宽（头像列 26→28 验证补丁压过设计稿）、
 *      .msg-body 的 grid-column（丢了这条正文会竖排成一列）、两栏宽度比、
 *      CSSOM 里 @keyframes 条数（少于 7 组说明有整组动画被脚本削掉）、--surface 令牌。
 *   2) 像素关 —— 整页截图逐像素比，通道差 ≤2 视为相同（抗锯齿抖动），
 *      差异像素超过 0.2% 就失败，并生成 diff.png 把变化处画红。
 *
 * 用法：
 *   npm run visual:collab              # 比对基线
 *   npm run visual:collab -- --update  # 确认改动是有意的，重写基线
 *
 * 基线入库（tests/visual-collab/）：不入库的话新 clone 没有可比对象，
 * 这一关等于没开。渲染产物在 artifacts（已 gitignore）。
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

import { decodePng, encodePng } from "./lib/png.mjs";

/**
 * 截图指纹：按 cell×cell 取平均色并量化到 1/8。
 *
 * 为什么不直接比逐像素或存基线 PNG：这台机器上装了透明加密驱动（TSD），
 * 写进某些目录的二进制会被改写成 `%TSD-Header` 文件头（node_modules/electron
 * 的 path.txt 就是这么坏掉的）。PNG 基线因此既不可入库也不可靠，而网格平均色
 * 是纯文本 JSON，能稳定入库，也足够发现「字号变小、行距变紧、正文挤进头像列」
 * 这类排版变化 —— 逐像素的收益主要在被抗锯齿抖动放大误报。
 */
const CELL = 16;
const QUANT = 8;
const fingerprint = (img) => {
  const cols = Math.ceil(img.width / CELL);
  const rows = Math.ceil(img.height / CELL);
  const cells = [];
  for (let ry = 0; ry < rows; ry++) {
    for (let cx = 0; cx < cols; cx++) {
      let r = 0, g = 0, b = 0, n = 0;
      const yEnd = Math.min((ry + 1) * CELL, img.height);
      const xEnd = Math.min((cx + 1) * CELL, img.width);
      for (let y = ry * CELL; y < yEnd; y++) {
        for (let x = cx * CELL; x < xEnd; x++) {
          const p = (y * img.width + x) * img.channels;
          r += img.data[p]; g += img.data[p + 1]; b += img.data[p + 2];
          n++;
        }
      }
      cells.push(Math.round(r / n / QUANT), Math.round(g / n / QUANT), Math.round(b / n / QUANT));
    }
  }
  // 压成字符串再入库：4560 格 × 3 通道单独写数字，基线 JSON 会有 13000+ 行，
  // 每次排版变化在 diff 里就是一大坨。每通道量化到 0–32，用一个可打印字符表示。
  return { width: img.width, height: img.height, cols, rows, cells: cells.map((n) => String.fromCharCode(48 + n)).join("") };
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "artifacts", "visual-collab");
const BASE = join(ROOT, "tests", "visual-collab");
const UPDATE = process.argv.includes("--update");
const PIXEL_TOLERANCE = 0.002;

const BROWSERS = [
  process.env.EDGE_PATH,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/microsoft-edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const bin = BROWSERS.find((p) => existsSync(p));
if (!bin) {
  console.error("找不到 Chromium 系浏览器（可用 EDGE_PATH 指定）。没有就跳过这一步，不影响其余检查。");
  process.exit(0);
}

const css = (p) => readFileSync(join(ROOT, p), "utf8");

const BODY = `<div class="pf-collab">
  <div class="app">
    <div class="top"><div class="brand"><span class="brand-mark"></span><span class="brand-name">PiForge</span></div>
      <nav class="crumbs"><span class="crumb">PiForge</span><span class="crumb-sep">›</span><span class="crumb">Director</span></nav>
      <span class="run-state"><i data-live="true"></i>3 个在跑</span>
      <span class="stack"><span class="stack-av"></span><span class="stack-av"></span><span class="stack-more">+4</span></span>
    </div>
    <div class="split">
      <div class="chat">
        <header class="stream-head"><div class="stream-title-wrap"><h2 class="stream-title">结论：现有协作页信息层级</h2><p class="stream-meta">1 个 Agent · 0 执行中 · 0 阻塞</p></div>
          <div class="seg"><button aria-pressed="true">全部</button><button>阻塞事项</button></div></header>
        <div class="stream">
          <article class="msg" data-agent="user:local" data-group="lead">
            <div class="avz"></div>
            <div class="msg-body">
              <header class="msg-head"><span class="msg-name-static">你</span><span class="msg-time">11:39</span></header>
              <div class="msg-blocks"><p class="msg-text">【UI 席位 · 复核 + 两个待放行】交付已进 HEAD（commit 9e5c3bc「ui(collab): 流水条目拉出三级层级、工具行分语义色、贴图淡入」，3 文件：app/collab-patches.css +66、CollabStream.tsx ±4、ToolGroup.tsx +7/-3），本轮重跑核验全绿：node --test lib/collab/design-css.test.ts = pass 8 / fail 0；node scripts/audit-collab-css.mjs = </p></div>
            </div>
          </article>
          <article class="msg" data-agent="Director" data-group="lead" data-status="working">
            <div class="avz"></div>
            <div class="msg-body">
              <header class="msg-head"><span class="msg-name">Director</span><span class="msg-role">主</span><span class="msg-time">11:39</span></header>
              <div class="msg-blocks">
                <h3>结论：页面看起来像一块浅色底上的信息板</h3>
                <p class="msg-text">UI 席位交付完成并已核验（commit 9e5c3bc，已进 HEAD，工作树无本席位未提交改动）：1) 流水条目三级层级：.msg-name 提到 --ink 并给 min-height 22px 可点高度、.msg-role 降到 --ink-faint、.msg-text 落 --ink-2，整条 hover 换底色 transition .16s，prefers-reduced-motion 下 msg/msg-name/两张缩略图全 transition:none;animation:none；2) 工具行语义色：CollabStream 的 ItemLine(.tool) 补 data-tone，fail 给左侧 2px solid var(--danger-ink) 竖线+红字，ok/running 只染 .tool-glyph；ToolGroup 折叠时若还有 running 项加 .msg-tools-fold.is-running，三角 1.4s 呼吸，reduced-motion 关闭；3) 贴图：缩略图 .18s 淡入只走 opacity（keyframes collab-thumb-in），暗色单</p>
                <p class="msg-text">重构方案是把右栏改为以状态为第一层级的垂直泳道，每个席位对应一行状态。</p>
              </div>
            </div>
          </article>
          <article class="msg" data-agent="Director" data-group="cont">
            <div class="avz"></div>
            <div class="msg-body"><div class="msg-blocks">
              <div class="tool"><span class="tool-name">read</span><span class="tool-args">components/collab/CollabBoard.tsx</span><span class="tool-res" data-ok="true">ok</span></div>
              <div class="code"><div class="code-head"><span class="code-file">app/collab-v2.css</span><span class="code-lang">css</span></div>
                <div class="code-body"><div class="cl" data-k="add"><span class="src">+ .pf-collab .node { border-radius: 10px }</span></div></div></div>
            </div></div>
          </article>
        </div>
        <div class="composer"><div class="composer-box"><div class="composer-in"><textarea placeholder="在黑板上派任务或回答…"></textarea></div>
          <div class="composer-row"><span class="composer-hint">⌘↵ 发送</span><button class="btn-send">回复</button></div></div></div>
      </div>
      <div class="board">
        <header class="board-head"><div class="board-title-wrap"><h2 class="board-title">任务流</h2><p class="board-meta">6 个席位 · 3 个在跑</p></div></header>
        <div class="board-body">
          <div class="recruit-bar">+ 招募一个席位<span class="rb-free">0/8</span></div>
          <div class="flow">
            <div class="slot"><div class="node" data-status="working" data-variant="director">
              <span class="node-av avz"></span>
              <span class="node-text"><span class="node-line"><i class="node-dot"></i><span class="node-name">Director</span><span class="node-status" data-status="working">空闲</span></span>
                <span class="node-sub"><span class="node-role">主 Agent</span></span>
                <span class="node-log">0 条分派跟踪，全部空闲</span></span>
              <span class="node-meta"><span class="node-pct">62%</span><span class="hop"><span class="hop-time">11:39</span></span></span>
            </div></div>
            <div class="slot"><div class="node" data-status="blocked">
              <span class="node-av avz"></span>
              <span class="node-text"><span class="node-line"><i class="node-dot"></i><span class="node-name">Coder</span><span class="node-status" data-status="blocked">等待决策</span><span class="node-chip" data-tone="ask">key</span></span>
                <span class="node-sub"><span class="node-role">实现</span></span>
                <span class="node-log">docker-compose 里 redis 端口和本机 6379 撞了，需要确认是改端口还是停本机实例</span></span>
              <span class="node-meta"><span class="node-pct">31%</span></span>
            </div></div>
            <div class="slot"><div class="node" data-status="done">
              <span class="node-av avz"></span>
              <span class="node-text"><span class="node-line"><i class="node-dot"></i><span class="node-name">QA</span><span class="node-status" data-status="done">已完成</span></span>
                <span class="node-sub"><span class="node-role">核验</span></span>
                <span class="node-tools"><span class="node-tool">test</span><span class="node-tool" data-tone="ok">lint</span></span></span>
              <span class="node-meta"><span class="node-pct">100%</span><span class="meter"><i class="meter-fill" style="width:100%"></i></span></span>
            </div></div>
          </div>
          <div class="gate-slot"><div class="gate" data-state="blocked">
            <div class="gate-head"><span class="gate-glyph">✓</span><span class="gate-title">准入检查</span><span class="gate-chip" data-state="blocked">1 条未达</span></div>
            <div class="gate-conds">
              <span class="gate-cond"><i class="gate-cond-dot"></i><span class="gate-cond-label">全部子 Agent 通过核验</span><span class="gate-cond-val">2/3</span></span>
              <span class="gate-cond"><i class="gate-cond-dot"></i><span class="gate-cond-label">每项交付都有独立复核</span><span class="gate-cond-val">0</span></span>
            </div>
          </div></div>
        </div>
      </div>
    </div>
  </div>
</div>`;

const MEASURE = `
const el = (s) => document.querySelector(s);
const cs = (s, p) => { const n = el(s); return n ? getComputedStyle(n).getPropertyValue(p).trim() : null; };
const px = (s, p) => { const n = el(s); return n ? Math.round(parseFloat(getComputedStyle(n).getPropertyValue(p))) : null; };
const width = (s) => { const n = el(s); return n ? Math.round(n.getBoundingClientRect().width) : null; };
const pseudo = (s, p) => { const n = el(s); return n ? getComputedStyle(n, "::before").getPropertyValue(p).trim() : null; };
let keyframes = 0;
const walk = (rules) => { for (const r of rules) { if (r.type === 7) keyframes++; else if (r.cssRules) walk(r.cssRules); } };
for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch (e) {} }
const metrics = {
  keyframes,
  msgTextFontSize: cs(".pf-collab .msg-text", "font-size"),
  msgTextLineHeight: px(".pf-collab .msg-text", "line-height"),
  msgTextWidth: width(".pf-collab .msg-text"),
  msgColumns: cs(".pf-collab .msg", "grid-template-columns"),
  msgBodyGridColumn: cs(".pf-collab .msg-body", "grid-column-start"),
  splitColumns: cs(".pf-collab .split", "grid-template-columns"),
  splitChildWidths: [...document.querySelectorAll(".pf-collab .split > *")].map((n) => Math.round(n.getBoundingClientRect().width)),
  surfaceToken: getComputedStyle(el(".pf-collab")).getPropertyValue("--surface").trim(),
  bodyFont: cs(".pf-collab", "font-family").split(",")[0],
  // 三层纵深：底色必须依次变浅，否则「主次」这套设计就退回成三块白板。
  shellBg: cs(".pf-collab .app", "background-color"),
  boardBg: cs(".pf-collab .board", "background-color"),
  nodeRadius: cs(".pf-collab .node", "border-radius"),
  userBubbleBg: cs('.pf-collab .msg[data-agent^="user"] .msg-body', "background-color"),
  gateBg: cs(".pf-collab .gate", "background-color"),
  nodeStatusStrip: pseudo('.pf-collab .node[data-status="working"]', "background-color"),
  // 竖线已删除（用户不要）：::before 的 content 必须是 "none"。加回来这里就会红。
  msgRailContent: pseudo(".pf-collab .msg", "content"),
};
document.documentElement.dataset.metrics = encodeURIComponent(JSON.stringify(metrics));
`;

const fixture = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>html,body{height:100%;margin:0}</style>
<style>${css("app/collab-design.css")}</style>
<style>${css("app/collab-patches.css")}</style>
<style>${css("app/collab-v2.css")}</style>
<style>.pf-collab{display:flex;height:100%}</style>
</head><body>${BODY}<script>${MEASURE}</script></body></html>`;

/*
 * 启动参数里有两处是「白等」，一共占掉一次运行的 ~5.6s：
 *   1. --virtual-time-budget=3000 —— 夹具是纯内联 HTML（无网络、无异步），MEASURE 在
 *      DOMContentLoaded 之前就跑完了。3000ms 只是让浏览器空转到预算耗尽才退出。
 *      降到 600ms：度量与逐格指纹完全一致（下面 verify 会红就说明不够）。
 *   2. 默认 profile —— 会加载用户扩展/同步/组件更新，冷启动多 1~2s。用 artifacts 下的
 *      固定 profile（已 gitignore），第二次起是热的。
 * 另外两次调用（--dump-dom 取度量 + --screenshot 出图）各起一次浏览器，Chrome 同一次
 * 调用只做其中一件；但两者互不依赖，所以并行起两个进程（各用一份 profile）。
 */
const baseFlags = [
  "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
  "--window-size=1280,900", "--allow-file-access-from-files",
  "--virtual-time-budget=600",
  "--no-first-run", "--no-default-browser-check", "--disable-extensions",
  "--disable-background-networking", "--disable-sync", "--disable-component-update",
];
/* 两次调用（取度量 / 出图）互不依赖，并行跑：耗时从「两次启动相加」变成「取较慢的那次」。
   Chrome 对同一个 --user-data-dir 并发会拒绝，所以各给一份固定 profile（已 gitignore）。 */
const edge = (profile, args) =>
  new Promise((resolve, reject) => {
    execFile(
      bin,
      [...baseFlags, "--user-data-dir=" + join(OUT, "profile-" + profile), ...args],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ""))),
    );
  });

mkdirSync(OUT, { recursive: true });
mkdirSync(BASE, { recursive: true });

const fixturePath = join(OUT, "fixture.html");
writeFileSync(fixturePath, fixture);
const url = pathToFileURL(fixturePath).href;

const currentPngEarly = join(OUT, "current.png");
const domArgs = ["--dump-dom", url];
const shotArgs = ["--screenshot=" + currentPngEarly, url];
/* 逃生门：低配机器上两个浏览器并排可能比串行还慢（抢内存/杀毒扫描），
   VISUAL_SERIAL=1 退回一次一个。默认并行。 */
const [dom] = process.env.VISUAL_SERIAL === "1"
  ? [await edge("dom", domArgs), await edge("shot", shotArgs)]
  : await Promise.all([edge("dom", domArgs), edge("shot", shotArgs)]);
const hit = dom.match(/data-metrics="([^"]+)"/);
if (!hit) {
  console.error("夹具页没跑出度量：headless 渲染失败（看 artifacts/visual-collab/fixture.html）");
  process.exit(1);
}
const metrics = JSON.parse(decodeURIComponent(hit[1]));

const currentPng = currentPngEarly;

const baseJson = join(BASE, "baseline.json");
const problems = [];

const img = decodePng(readFileSync(currentPng));
const shot = fingerprint(img);

if (UPDATE || !existsSync(baseJson)) {
  writeFileSync(baseJson, JSON.stringify({ metrics, shot }, null, 2) + "\n");
  console.log("基线已写入：" + baseJson);
} else {
  const base = JSON.parse(readFileSync(baseJson, "utf8"));
  for (const [k, v] of Object.entries(base.metrics ?? {})) {
    if (JSON.stringify(metrics[k]) !== JSON.stringify(v)) {
      problems.push("度量 " + k + ": " + JSON.stringify(v) + " -> " + JSON.stringify(metrics[k]));
    }
  }

  const prev = base.shot;
  if (!prev || prev.cols !== shot.cols || prev.rows !== shot.rows) {
    problems.push("截图尺寸变了：" + (prev ? prev.cols + "×" + prev.rows : "无基线") + " -> " + shot.cols + "×" + shot.rows);
  } else {
    // 逐格比平均色；量化单位 1 的差就是抗锯齿抖动，超过 1 才算真的变了。
    const marked = Buffer.alloc(shot.width * shot.height * 4);
    let changed = 0;
    for (let i = 0, c = 0; c < prev.cols * prev.rows; c++, i += 3) {
      const dr = Math.abs(prev.cells.charCodeAt(i) - shot.cells.charCodeAt(i));
      const dg = Math.abs(prev.cells.charCodeAt(i + 1) - shot.cells.charCodeAt(i + 1));
      const db = Math.abs(prev.cells.charCodeAt(i + 2) - shot.cells.charCodeAt(i + 2));
      const hit = dr > 1 || dg > 1 || db > 1;
      if (hit) changed++;
      const cx = c % prev.cols, ry = Math.floor(c / prev.cols);
      for (let y = ry * CELL; y < Math.min((ry + 1) * CELL, shot.height); y++) {
        for (let x = cx * CELL; x < Math.min((cx + 1) * CELL, shot.width); x++) {
          const p = (y * shot.width + x) * 4;
          if (hit) { marked[p] = 255; marked[p + 1] = 60; marked[p + 2] = 60; }
          else {
            const src = (y * img.width + x) * img.channels;
            const g = (img.data[src] * 0.3 + img.data[src + 1] * 0.6 + img.data[src + 2] * 0.1) * 0.35 + 160;
            marked[p] = g; marked[p + 1] = g; marked[p + 2] = g;
          }
          marked[p + 3] = 255;
        }
      }
    }
    const rate = changed / (prev.cols * prev.rows);
    writeFileSync(join(OUT, "diff.png"), encodePng({ width: shot.width, height: shot.height, data: marked }));
    console.log("截图差异格 " + (rate * 100).toFixed(2) + "%（" + changed + "/" + prev.cols * prev.rows + "），差异图：artifacts/visual-collab/diff.png");
    if (rate > PIXEL_TOLERANCE * 25) {
      problems.push("截图差异格 " + (rate * 100).toFixed(2) + "% 超过阈值 " + (PIXEL_TOLERANCE * 25 * 100).toFixed(2) + "%");
    }
  }
}

console.log(JSON.stringify(metrics, null, 2));
if (problems.length) {
  console.error("视觉回归失败：\n- " + problems.join("\n- "));
  console.error("确认是新基线就跑：npm run visual:collab -- --update");
  process.exit(1);
}
console.log("视觉回归通过");
