#!/usr/bin/env node
/**
 * 把 Agent Host + Pi SDK 打成**单文件 ESM**（冷启动优化，阶段表见 bench/startup_stats.py）。
 *
 * 为什么需要：`agent-host/dist` 是 tsc 逐文件产物，直接跑要过 Pi SDK 的整张 ESM 模块图
 * （打包版实测 5,917 个 .js，node_modules 共 20,239 个文件）。实测同一台机器上：
 *
 *   未打包入口 import  3,144 / 3,346 / 3,464 ms      ← 90% 的冷启动时间在这里
 *   单文件 bundle      697 / 720 / 740 ms            ← 只剩"读一个 15 MB 文件 + 编译"
 *
 * 所以 32 s 里绝大部分不是扩展发现 / toolchain 扫描 / MCP（这些实测都 < 100 ms），
 * 而是**按文件解析 ESM 图的固定开销**（每文件一次 stat/read/resolve）。
 *
 * 两个必须同步处理的 SDK 运行时耦合：
 *   1. `dist/utils/image-resize.js` 用 `new URL("./image-resize-worker.js", import.meta.url)`
 *      定位 Worker —— 打包后 import.meta.url 变成 bundle 自己，所以要把该文件复制到 bundle 旁边；
 *   2. `getPackageDir()` 从 `import.meta.url` 往上找 `package.json` —— 打包后找不到，
 *      由 `ensure-standalone-agent-host.mjs` 生成的入口 wrapper 先设 `PI_PACKAGE_DIR`。
 */
import { build } from "esbuild";
import { builtinModules } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { buildDirs } from "./lib/build-dirs.mjs";
import { bundlePiCore } from "./bundle-pi-core.mjs";
import { writeCjsGlobalsShim, CJS_REQUIRE_BANNER } from "./lib/esm-cjs-globals.mjs";
import { piCoreResolvePlugin } from "./lib/pi-core-entries.mjs";

const projectRoot = process.cwd();
const dirs = buildDirs(projectRoot);
const entry = path.join(dirs.agentHostDist, "agent-host", "index.js");
/**
 * orchestrator 的 worker 也是「bundle 旁边的兄弟文件」：host 侧用
 * `new URL("./orchestrator-worker.js", import.meta.url)` 定位（见 orchestrator.ts
 * 的 defaultLaunch）。bundle 之后 import.meta.url 是 host.mjs，
 * 所以这个入口必须单独打一份放在同一目录 —— 否则 spawn 出来的子进程立刻
 * MODULE_NOT_FOUND 退出，表现是「spawn 成功、状态秒变 stopped/crashed、
 * report 里只有一段 Cannot find module」。
 */
const workerEntry = path.join(dirs.agentHostDist, "agent-host", "orchestrator-worker.js");
const outDir = dirs.agentHostBundle;
const outfile = path.join(outDir, "host.mjs");
const workerOutfile = path.join(outDir, "orchestrator-worker.js");

/** SDK 里通过 `new URL(..., import.meta.url)` 定位的资源文件（打包后必须并排放）。 */
const runtimeAssets = [
  ["node_modules/@earendil-works/pi-coding-agent/dist/utils/image-resize-worker.js", "image-resize-worker.js"],
  /**
   * Photon（图片缩小/重编码）的 wasm。SDK 的 photon.js 内联进 bundle 后会用
   * `join(__dirname, "photon_rs_bg.wasm")` 去读它；bundle 是 ESM，原生没有
   * __dirname（见下方 banner）。缺任何一个 → loadPhoton() 返回 null →
   * 所有超限图片被 "[Image omitted: could not be resized…]" 吃掉。
   */
  ["node_modules/@earendil-works/pi-coding-agent/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "photon_rs_bg.wasm"],
  /**
   * codemode 的 QuickJS worker 入口。SDK 在 `PI_BUNDLED_NODE` 为真时走
   * `resolveCodemodeWorkerSpecifier` 的 bundled-node 分支：
   * `new URL("./codemode-worker.js", import.meta.url)`（见 pi-coding-agent/dist/config.js）。
   * bundle 之后 import.meta.url 就是 host.mjs，所以必须把这个 chunk 复制到 bundle 旁边，
   * 否则 codemode 工具整体不可用（报 ENOENT .../agent-host/codemode-worker.js，
   * 打包版 0.11.x 中招，2026-10-26 修）。
   */
  ["node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/codemode-worker.js", "codemode-worker.js"],
];

for (const required of [entry, workerEntry]) {
  if (!existsSync(required)) {
    console.error(`bundle-agent-host: missing ${required} (run npm run build:agent-host)`);
    process.exit(1);
  }
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const PI_CORE_PACKAGE_ROOT = path.join(projectRoot, "node_modules", "@earendil-works", "pi-coding-agent");
/**
 * bundle 里内联进去的那份 SDK 的版本：构建时从 node_modules 读，
 * 和 esbuild 实际打进 bundle 的代码同源。
 */
const piCoreVersion = (() => {
  try {
    return JSON.parse(readFileSync(path.join(PI_CORE_PACKAGE_ROOT, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
})();
/**
 * SDK 不再内联进 host.mjs：全部 external 成 `./pi-core/<name>.mjs`。
 * 这样换核心 = 替换 pi-core/ 目录，host.mjs 与冷启动都不受影响。
 */
await bundlePiCore({ projectRoot });

/** 垫片只参与打包，构建完就删（`assertNoLeftoverImports` 认得 `./` 前缀，不会误报）。 */
const cjsGlobalsDir = path.join(dirs.agentHostDist, ".cjs-globals");
const cjsGlobalsShim = writeCjsGlobalsShim(cjsGlobalsDir);

const shared = {
  bundle: true,
  plugins: [piCoreResolvePlugin()],
  platform: "node",
  format: "esm",
  // Electron 43 内置 Node 24；本地 `npm run dev` 用 Node 24，两边都吃得下 node20 语法。
  target: "node20",
  absWorkingDir: projectRoot,
  logLevel: "warning",
  metafile: true,
  legalComments: "none",
  // 依赖一律打进单文件：留下任何 bare import 都会把 ESM 图重新引回来。
  packages: "bundle",
  /**
   * Pi SDK 用它判断「当前是不是打包过的 Node 发行版」（`config.ts` 的
   * `isBundledNode = typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE`）。
   * 不 define 的话它当自己是未打包的 dist 树，按 `import.meta.url`（= bundle 自己）
   * 算 alias 去加载**扩展**，加载失败被吞成一句 session 级报错
   * —— 表现就是「Host 起来了、RPC 全通，但用户扩展一条都不生效」
   * （v0.9.2 打 bundle 起就有，2026-10-25 由 macOS 打包冒烟的
   * extension_ui_request 超时抓出来；Windows/Linux 的 dist 没跑这条冒烟所以一直绿）。
   * 定义了之后走 SDK 预设的 embedded 路径：jiti/static + virtualModules。
   */
  define: {
    PI_BUNDLED_NODE: "true",
    /**
     * 核心版本号必须打包时写死：SDK 的 `dist/config.js` 靠 `import.meta.url` 往上找自己的
     * package.json 才拿到 `VERSION`，bundle 里没有这个文件，于是恒为占位的 "0.0.0"，
     * 设置页就会显示「当前 0.0.0 · 有更新」。`lib/upstream-version.ts` 优先读这个常量。
     */
    ...(piCoreVersion ? { "process.env.PIFORGE_PI_CORE_VERSION": JSON.stringify(piCoreVersion) } : {}),
  },
  /**
   * CJS 全局量：`__dirname` / `__filename` 走 inject、`require` 走 banner（只此一行）。
   *
   * `require`：esbuild 的 `__require` 需要作用域里有 `require`，否则 CJS 依赖
   * （cross-spawn → `require("child_process")`）直接抛 Dynamic require 失败。
   * 它只认**自由变量**，`inject` 不碰 esbuild 自己吐的帮手，所以只能继续用 banner。
   * `__dirname`：内联的 CJS 依赖（photon_rs.js 读 wasm）直接用她，指向 bundle 自身
   * 目录才能在 resources/standalone/agent-host/ 下找到并排的 photon_rs_bg.wasm。
   * **两者都不能再写成 banner**：顶层 `const __dirname` 会与 SDK 自己顶层的同名
   * 声明撞成解析期 SyntaxError（详见 scripts/lib/esm-cjs-globals.mjs）。
   */
  inject: [cjsGlobalsShim],
  banner: { js: CJS_REQUIRE_BANNER },
};

const result = await build({ ...shared, entryPoints: [entry], outfile });
const workerResult = await build({ ...shared, entryPoints: [workerEntry], outfile: workerOutfile });
rmSync(cjsGlobalsDir, { recursive: true, force: true });

// 只关心"真的会去磁盘找文件"的 bare specifier：node 内建模块（带不带 node: 前缀）不算。
const builtins = new Set(builtinModules);
function assertNoLeftoverImports(file) {
  const source = readFileSync(file, "utf8");
  const leftover = [...source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s*"([^"]+)"/gmu)]
    .map((match) => match[1])
    .filter((specifier) => !specifier.startsWith(".") && !specifier.startsWith("file:"))
    .filter((specifier) => !specifier.startsWith("node:"))
    .filter((specifier) => !builtins.has(specifier))
    .filter((specifier) => !specifier.startsWith("data:") && !specifier.startsWith("bun:"));
  if (leftover.length > 0) {
    console.error(
      `bundle-agent-host: ${path.basename(file)} 仍有未内联的依赖 import（会把 ESM 图拉回来）：${[...new Set(leftover)].slice(0, 5).join(", ")}`,
    );
    process.exit(1);
  }
}
assertNoLeftoverImports(outfile);
assertNoLeftoverImports(workerOutfile);

const copied = [];
for (const [from, to] of runtimeAssets) {
  const sourcePath = path.join(projectRoot, from);
  if (!existsSync(sourcePath)) continue;
  copyFileSync(sourcePath, path.join(outDir, to));
  copied.push(to);
}

/**
 * 自检：bundle 里每一处 `new URL("./x.js", import.meta.url)` 引的兄弟文件都必须真的
 * 落在 bundle 目录里。这条是 0.13.x「orchestrator 全坏」的根因守卫 —— 当时
 * host.mjs 里有这行，但打包脚本只 copy 了 codemode/image-resize 两个 worker，
 * spawn 出来的子进程直接 MODULE_NOT_FOUND。
 */
function assertSiblingAssets(file) {
  const source = readFileSync(file, "utf8");
  const referenced = new Set(
    [...source.matchAll(/new URL\("\.\/([\w.@-]+\.(?:m?js|wasm))", import\.meta\.url\)/gu)].map((match) => match[1]),
  );
  referenced.delete(path.basename(file));
  const missing = [...referenced].filter((name) => !existsSync(path.join(outDir, name)));
  if (missing.length > 0) {
    console.error(
      `bundle-agent-host: ${path.basename(file)} 用 import.meta.url 定位的兄弟文件没打进来：${missing.join(", ")}`,
    );
    console.error("  修法：在 bundle-agent-host.mjs 里把它加进 runtimeAssets 或单独 build 一个入口。");
    process.exit(1);
  }
  return [...referenced];
}
const siblings = new Set([...assertSiblingAssets(outfile), ...assertSiblingAssets(workerOutfile)]);

function summarize(file, buildResult) {
  const key = path.relative(projectRoot, file).split(path.sep).join("/");
  const inputs = Object.keys(buildResult.metafile.outputs[key]?.inputs ?? buildResult.metafile.inputs);
  return `${inputs.length} modules → ${key} (${(statSync(file).size / 1048576).toFixed(1)} MB)`;
}
const hostLine = summarize(outfile, result);
const workerLine = summarize(workerOutfile, workerResult);
console.log(
  `bundle-agent-host: ${hostLine} + ${workerLine}` +
    (copied.length ? ` + assets: ${copied.join(", ")}` : "") +
    (siblings.size ? ` + siblings: ${[...siblings].join(", ")}` : ""),
);
