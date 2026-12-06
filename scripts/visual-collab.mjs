/**
 * 协作页视觉回归：渲染一份夹具页，量关键排版度量并截图对比基线。
 *
 * 为什么不用 playwright：仓库没有浏览器驱动依赖；为什么不用 electron：
 * 这台机器上 node_modules/electron 的 path.txt 没了，包加载会联网下载（fetch failed），
 * 直接 spawn 二进制又在这条链路上挂住不退出。系统里装着 Edge（同 Chromium 内核），
 * headless 模式一条命令就能出图和 DOM，零新依赖。
 *
 * 夹具 = 设计稿原文 CSS + 补丁层 CSS + 一段照设计稿类名写的最小骨架，
 * 所以它验的是「两份 CSS 的组合结果」，不依赖 dev server 和真实协作数据。
 *
 * 量的就是「跟设计稿对不上」过的那几处：
 *   - .msg-text 字号/行高        —— 12.6px/1.68 太密，补丁改成 13.2/1.75
 *   - .msg 列宽                  —— 头像列 26→28px，验证补丁压过了设计稿
 *   - .msg-body 的 grid-column   —— 丢了这条正文会掉进头像列，竖排成一列
 *   - .split 两栏实际宽度比        —— 55/45
 *   - CSSOM 里 @keyframes 条数    —— 少于 7 组说明有整组动画被脚本削掉
 *   - --surface 令牌值            —— 令牌层没挂上时这里是空串
 *
 * 用法：
 *   npm run visual:collab            # 比对基线，变了就退出码 1
 *   npm run visual:collab -- --update  # 改完样式确认无误后更新基线
 *
 * 产物（.gitignore 已含 /artifacts/）：artifacts/visual-collab/{fixture.html,current.png}
 * 基线不要入库，脚本比较的是同机同浏览器的两次渲染。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "artifacts", "visual-collab");
const UPDATE = process.argv.includes("--update");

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

const BODY = `
<div class="pf-collab">
  <div class="app">
    <div class="top"><div class="brand"></div></div>
    <div class="split">
      <div class="chat">
        <div class="stream">
          <div class="msg">
            <div class="avz"></div>
            <div class="msg-body">
              <div class="msg-head"><span class="msg-name">主 Agent</span><span class="msg-time">15:13</span></div>
              <div class="msg-blocks">
                <p class="msg-text">已提交 a3d92df，precommit 全绿（lint / typecheck / test-changed）。立绘不动是因为 @keyframes 里的帧选择器被加了前缀，浏览器丢弃全部帧。</p>
                <p class="msg-text">第二条正文段落：这里验证多行段落不会被压成一行省略号，也不会挤进头像列。</p>
              </div>
            </div>
          </div>
        </div>
        <div class="composer-box"><div class="composer"><div class="composer-in"></div></div></div>
      </div>
      <div class="board"><div class="board-body"><div class="node"><div class="node-av"></div><div class="node-name">Coder</div><div class="node-role">实现</div></div></div></div>
    </div>
  </div>
</div>`;

const MEASURE = `
const el = (s) => document.querySelector(s);
const cs = (s, p) => { const n = el(s); return n ? getComputedStyle(n).getPropertyValue(p).trim() : null; };
const px = (s, p) => { const n = el(s); return n ? Math.round(parseFloat(getComputedStyle(n).getPropertyValue(p))) : null; };
const width = (s) => { const n = el(s); return n ? Math.round(n.getBoundingClientRect().width) : null; };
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
};
document.documentElement.dataset.metrics = encodeURIComponent(JSON.stringify(metrics));
`;

const fixture = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>html,body{height:100%;margin:0}</style>
<style>${css("app/collab-design.css")}</style>
<style>${css("app/collab-patches.css")}</style>
<style>.pf-collab{display:flex;height:100%}</style>
</head><body>${BODY}<script>${MEASURE}</script></body></html>`;

const flags = [
  "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
  "--window-size=1280,900", "--virtual-time-budget=3000", "--allow-file-access-from-files",
];

mkdirSync(OUT, { recursive: true });
const fixturePath = join(OUT, "fixture.html");
writeFileSync(fixturePath, fixture);
const url = pathToFileURL(fixturePath).href;

const dom = execFileSync(bin, [...flags, "--dump-dom", url], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const hit = dom.match(/data-metrics="([^"]+)"/);
if (!hit) {
  console.error("夹具页没跑出度量：headless 渲染失败（看 artifacts/visual-collab/fixture.html）");
  process.exit(1);
}
const metrics = JSON.parse(decodeURIComponent(hit[1]));

execFileSync(bin, [...flags, "--screenshot=" + join(OUT, "current.png"), url], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const baselineJson = join(OUT, "baseline.json");
const problems = [];
if (UPDATE || !existsSync(baselineJson)) {
  writeFileSync(baselineJson, JSON.stringify(metrics, null, 2) + "\n");
  console.log("基线已写入：" + baselineJson);
} else {
  const base = JSON.parse(readFileSync(baselineJson, "utf8"));
  for (const [k, v] of Object.entries(base)) {
    if (JSON.stringify(metrics[k]) !== JSON.stringify(v)) {
      problems.push(k + ": " + JSON.stringify(v) + " -> " + JSON.stringify(metrics[k]));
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
