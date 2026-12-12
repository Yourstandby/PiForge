#!/usr/bin/env node
/**
 * CI 护栏：打包产物必须是"静态直出 + Host 入口"的布局（不需要 GUI）。
 *
 *   node scripts/smoke-packaged-layout.mjs
 *   node scripts/smoke-packaged-layout.mjs --exe release/win-unpacked/PiForge.exe
 *
 * 断言（任一不满足即 CI 红）：
 *   1. resources/static/index.html 存在（静态直出产物进包）；
 *   2. resources/standalone/agent-host/index.js 存在（Host 入口进包）；
 *   3. resources/standalone/node_modules **不存在**（Host 是 esbuild 单文件 bundle，
 *      Pi SDK 已内联；整棵树 109 MB 全是死重，见 electron-builder.yml 的三条依据）；
 *   4. resources/standalone/server.js **不存在**（Next 服务已删除，零内部端口）；
 *   5. bundle 旁边的 runtime assets 齐全（codemode-worker.js / image-resize-worker.js /
 *      photon_rs_bg.wasm）—— 它们的路径由 SDK 用 `new URL(..., import.meta.url)` 算，
 *      打包后就是 host.mjs 的同目录，少一个就是工具静默失效（见 scripts/bundle-agent-host.mjs）；
 *   6. `resources/app.asar` 内容完整（结构 + 每个文件的 SHA256 + package.json 的 main
 *      指向存在的文件）。
 *
 * 背景：`build:static` 会清掉 `.next/standalone`，所以 pack/dist 的顺序必须是
 * static → standalone。顺序写反时应用会"壳能打开、引擎起不来"，这个脚本让
 * 那种包在 CI 就被拦下（配合 scripts/check-pack-order.mjs 的静态检查）。
 */
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { checkPackagedAsarIntegrity } from "./lib/packaged-asar-integrity.mjs";
import { checkPackagedStaticAssets } from "./lib/packaged-static-assets.mjs";
import { defaultTarget, resourcesDirFor } from "./lib/smoke-target.mjs";

const args = process.argv.slice(2);
const exeIndex = args.indexOf("--exe");
const exe = path.resolve(exeIndex === -1 ? defaultTarget() : args[exeIndex + 1]);

const resourcesDir = resourcesDirFor(exe, path);
const checks = [
  { label: "可执行文件", file: exe, mustExist: true },
  { label: "静态直出 index.html", file: path.join(resourcesDir, "static", "index.html"), mustExist: true },
  { label: "静态直出 chunks", file: path.join(resourcesDir, "static", "_next", "static", "chunks"), mustExist: true },
  { label: "Agent Host 入口", file: path.join(resourcesDir, "standalone", "agent-host", "index.js"), mustExist: true },
  // Pi SDK 文档随包：系统提示按 getPackageDir() 给出 <包目录>/docs 与 /examples，
  // 打包后 getPackageDir() 就是 agent-host/。少一份 = 模型点开提示里的路径拿到 ENOENT。
  {
    label: "Pi SDK 文档（docs/codemode.md）",
    file: path.join(resourcesDir, "standalone", "agent-host", "docs", "codemode.md"),
    mustExist: true,
  },
  // node_modules 已被裁剪：只留"按路径读文件"的几项，纯 JS 依赖都在 bundle 里。
  // 这几条是运行期真的会读的文件，删任何一条都会变成"Host 起得来但某个功能 ENOENT"。
  {
    label: "codemode QuickJS wasm",
    file: path.join(resourcesDir, "standalone", "node_modules", "quickjs-wasi", "quickjs.wasm"),
    mustExist: true,
  },
  {
    label: "pi-tui 原生 prebuild",
    file: path.join(resourcesDir, "standalone", "node_modules", "@earendil-works", "pi-tui", "native"),
    mustExist: true,
  },
  // 反向断言：这些纯 JS 依赖都内联进 host.mjs 了，留在包里就是死重。
  {
    label: "next（应已裁掉，纯运行时不需要）",
    file: path.join(resourcesDir, "standalone", "node_modules", "next"),
    mustExist: false,
  },
  // bundle 旁边的 runtime assets：SDK 用 `new URL(..., import.meta.url)` 定位，
  // 打包后 import.meta.url 是 host.mjs，所以这些文件必须和它在同一目录。
  // 0.11.x 漏了 codemode-worker.js，表现是「Host 起得来、RPC 全通，但 codemode 直接 ENOENT」。
  {
    label: "codemode worker（Host bundle 旁）",
    file: path.join(resourcesDir, "standalone", "agent-host", "codemode-worker.js"),
    mustExist: true,
  },
  {
    label: "image-resize worker（Host bundle 旁）",
    file: path.join(resourcesDir, "standalone", "agent-host", "image-resize-worker.js"),
    mustExist: true,
  },
  // 0.13.x 漏了 orchestrator-worker.js：Host 起得来、编排面板能看到 worker，
  // 但子进程一 spawn 就 MODULE_NOT_FOUND 秒退（状态 stopped，report 只有 stderr）。
  {
    label: "orchestrator worker（Host bundle 旁）",
    file: path.join(resourcesDir, "standalone", "agent-host", "orchestrator-worker.js"),
    mustExist: true,
  },
  {
    label: "photon wasm（Host bundle 旁）",
    file: path.join(resourcesDir, "standalone", "agent-host", "photon_rs_bg.wasm"),
    mustExist: true,
  },
  // 核心是独立目录（可热替换）：host.mjs 只 external 引用 ./pi-core/<name>.mjs。
  // 少一个入口 = host 启动即 MODULE_NOT_FOUND；缺 meta.json = 换核心无法校验版本。
  {
    label: "Pi 核心入口 core",
    file: path.join(resourcesDir, "standalone", "agent-host", "pi-core", "core.mjs"),
    mustExist: true,
  },
  {
    label: "Pi 核心入口 ai",
    file: path.join(resourcesDir, "standalone", "agent-host", "pi-core", "ai.mjs"),
    mustExist: true,
  },
  {
    label: "Pi 核心元信息",
    file: path.join(resourcesDir, "standalone", "agent-host", "pi-core", "meta.json"),
    mustExist: true,
  },
  { label: "Next standalone server.js（应已删除）", file: path.join(resourcesDir, "standalone", "server.js"), mustExist: false },
];

const problems = [];
for (const check of checks) {
  const present = existsSync(check.file);
  if (check.mustExist && !present) problems.push(`缺少${check.label}：${check.file}`);
  if (!check.mustExist && present) problems.push(`${check.label} 仍在包里：${check.file}`);
}

// 静态资源完整性：index.html 引用的每个 `/_next/static/**` 必须真的在包里。
// 少一个 chunk = 页面停在 SSR 空壳（正文约 160 字）、React 永远不 hydrate，
// 但 `/api/**` 仍然正常 —— 这就是“后端好、前端白屏”的典型形状。
const assets = checkPackagedStaticAssets(resourcesDir);
for (const problem of assets.problems) problems.push(problem);

// app.asar 内容完整性：目录布局全对但归档内容被改写过时，Electron 会在 main.js
// 跑第一行之前就退出（双击没反应/闪退、logs/main.log 一个字都不写）。布局检查
// 看不出这种坏包，所以必须校验哈希。
const asar = checkPackagedAsarIntegrity(path.join(resourcesDir, "app.asar"));
for (const problem of asar.problems) problems.push(problem);

if (problems.length > 0) {
  console.error("smoke-packaged-layout: FAIL（打包产物不完整）");
  for (const problem of problems) console.error(`  - ${problem}`);
  // 两类失败的补救手段完全不同：布局缺件要重排构建顺序，asar 内容坏了只能重打。
  if (problems.length > asar.problems.length) {
    console.error("  常见原因：pack/dist 的顺序写反（先 standalone 再 static）→ `.next/standalone` 被清掉。");
    console.error("  修复：node scripts/check-pack-order.mjs 会指出顺序问题；然后 npm run pack");
  }
  if (asar.problems.length > 0) {
    console.error("  app.asar 内容坏了只能重打：npm run pack。别在 electron-builder 跑完前中断，");
    console.error("  也别让两个构建同时往 release/ 写；只重建 asar：node scripts/build-installer.mjs --dir");
  }
  process.exit(1);
}
console.log(`smoke-packaged-layout: PASS（${path.relative(process.cwd(), resourcesDir)}）`);
console.log(
  `  index.html 引用 ${assets.details.referenced} 个根绝对资源，全部在 resources/static 里`,
);
console.log(
  `  app.asar ${asar.details.files} 个文件，${asar.details.verified} 个 SHA256 校验通过` +
    `（package.json main=${asar.details.mainEntry}）`,
);
