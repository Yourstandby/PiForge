#!/usr/bin/env node
/**
 * 把 Pi SDK 单独打成**可热替换的核心目录** `agent-host/bundle/pi-core/`。
 *
 * 背景：`bundle-agent-host.mjs` 把 SDK 内联进 host.mjs，安装包用户想换核心只能重装
 * 整个应用。把 SDK 拆成独立目录后，host.mjs 里只剩 `import ... from "./pi-core/core.mjs"`，
 * 换核心 = 原子替换 pi-core/ 目录（host 不动、冷启动不变）。
 *
 * 单实例：6 个入口由**同一次** esbuild build（splitting）产出，SDK 内部模块落进共享
 * chunk。分两次打会出现两份 pi-ai，ModelRegistry / 配置单例都会分裂。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { buildDirs } from "./lib/build-dirs.mjs";
import { writeCjsGlobalsShim, CJS_REQUIRE_BANNER } from "./lib/esm-cjs-globals.mjs";
import { PI_CORE_ENTRIES, PI_CORE_HOST_API } from "./lib/pi-core-entries.mjs";

/** SDK 用 `new URL("./x", import.meta.url)` 定位的兄弟文件 —— 必须落在 pi-core/ 里。 */
const PI_CORE_ASSETS = [
  ["node_modules/@earendil-works/pi-coding-agent/dist/utils/image-resize-worker.js", "image-resize-worker.js"],
  ["node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/codemode-worker.js", "codemode-worker.js"],
  ["node_modules/@earendil-works/pi-coding-agent/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "photon_rs_bg.wasm"],
  ["node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "photon_rs_bg.wasm"],
];

const PI_CORE_PACKAGE = "@earendil-works/pi-coding-agent";

/** SDK 里加载 photon 的那一行（dist/utils/photon.js 与 src/utils/photon.ts 同形）。 */
const PHOTON_LOAD_RE = /photonModule\s*=\s*await\s+import\(\s*["']@silvia-odwyer\/photon-node["']\s*\)/u;

/**
 * photon-node 是 CJS：esbuild 把它打成 `export default require_photon_rs()` 的 chunk，
 * SDK 的 `photonModule = await import("@silvia-odwyer/photon-node")` 拿到的是
 * `{ default: 真模块 }`，于是 `photon.PhotonImage` 为 undefined → resizeImage 抛错被
 * catch 成 null → 任何图片都变成
 * "[Image omitted: could not be resized below the inline image size limit.]"（图全挂）。
 *
 * 这里在打包期给加载点补一层 default 解包：优先带 named 导出的命名空间，否则回退 .default。
 */
export function patchPhotonLoaderSource(source) {
  if (!PHOTON_LOAD_RE.test(source)) {
    return { source, patched: false };
  }
  return {
    source: source.replace(
      PHOTON_LOAD_RE,
      'const __photonNamespace = await import("@silvia-odwyer/photon-node"); photonModule = __photonNamespace?.PhotonImage ? __photonNamespace : (__photonNamespace?.default ?? __photonNamespace)',
    ),
    patched: true,
  };
}

function photonCjsInteropPlugin() {
  const stats = { seen: 0, patched: 0 };
  const plugin = {
    name: "photon-cjs-interop",
    setup(build) {
      build.onLoad({ filter: /utils[\\/]photon\.(js|ts)$/ }, (args) => {
        stats.seen += 1;
        const loader = args.path.endsWith(".ts") ? "ts" : "js";
        const original = readFileSync(args.path, "utf8");
        const { source, patched } = patchPhotonLoaderSource(original);
        if (patched) stats.patched += 1;
        return { contents: source, loader };
      });
    },
  };
  return { plugin, stats };
}

function readCoreVersion(projectRoot) {
  try {
    const manifest = path.join(projectRoot, "node_modules", ...PI_CORE_PACKAGE.split("/"), "package.json");
    return JSON.parse(readFileSync(manifest, "utf8")).version ?? null;
  } catch {
    return null;
  }
}

export async function bundlePiCore(options = {}) {
  const projectRoot = options.projectRoot ?? process.cwd();
  const dirs = buildDirs(projectRoot);
  const outDir = path.join(dirs.agentHostBundle, "pi-core");
  const coreVersion = readCoreVersion(projectRoot);
  if (!coreVersion) {
    throw new Error("bundle-pi-core: 找不到 node_modules 里的 pi-coding-agent（先 npm install）");
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // 入口文件必须真实存在（esbuild 多入口不支持 stdin）；用项目内的临时目录，
  // 这样入口里的裸 import 能按正常 node_modules 解析链找到包。
  const entryDir = path.join(dirs.agentHostDist, ".pi-core-entries");
  rmSync(entryDir, { recursive: true, force: true });
  mkdirSync(entryDir, { recursive: true });
  // esbuild 的数组入口用文件名做输出名（entryNames: "[name]"）。
  const entryPoints = [];
  for (const [name, specifier] of Object.entries(PI_CORE_ENTRIES)) {
    const file = path.join(entryDir, `${name}.mjs`);
    writeFileSync(file, `export * from ${JSON.stringify(specifier)};\n`, "utf8");
    entryPoints.push(file);
  }

  /**
   * CJS 全局量：`__dirname` / `__filename` 走 inject、`require` 走 banner。
   * 为什么不能全用 banner（旧写法）：会与 SDK 1.8.0 顶层同名声明撞成解析期
   * SyntaxError，见 scripts/lib/esm-cjs-globals.mjs。
   */
  const cjsGlobalsShim = writeCjsGlobalsShim(entryDir);
  const photonInterop = photonCjsInteropPlugin();

  try {
    const result = await build({
      entryPoints,
      absWorkingDir: projectRoot,
      outdir: outDir,
      entryNames: "[name]",
      chunkNames: "chunk-[hash]",
      // host.mjs 里引的是 ./pi-core/core.mjs，扩展名必须跟着对齐。
      outExtension: { ".js": ".mjs" },
      assetNames: "[name]",
      bundle: true,
      splitting: true,
      platform: "node",
      format: "esm",
      target: "node20",
      packages: "bundle",
      metafile: true,
      legalComments: "none",
      logLevel: "warning",
      define: { PI_BUNDLED_NODE: "true" },
      inject: [cjsGlobalsShim],
      banner: { js: CJS_REQUIRE_BANNER },
      plugins: [photonInterop.plugin],
    });

    for (const [from, to] of PI_CORE_ASSETS) {
      const source = path.join(projectRoot, from);
      if (!existsSync(source)) continue;
      const target = path.join(outDir, to);
      if (existsSync(target)) continue;
      cpSync(source, target);
    }

    /**
     * PiForge 侧构建摘要：SDK 版本相同不代表内容相同——打包补丁、asset 拷贝都在这一步。
     * 打包版用户端按 core 版本做幂等短路（装了同版本就不再下载），没有 buildId
     * 就永远拿不到同版本的修复重发。
     */
    const outputs = Object.keys(result.metafile.outputs).filter((key) => key.endsWith(".mjs") || key.endsWith(".js"));

    const buildId = computeBuildId(outputs.map((key) => path.resolve(projectRoot, key)));
    const meta = {
      core: coreVersion,
      buildId,
      /** host 侧调用面版本：不匹配就拒绝加载（新核心 + 旧 host 会静默出错）。 */
      hostApi: PI_CORE_HOST_API,
      builtAt: new Date().toISOString(),
    };
    writeFileSync(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    assertOutputsParse(outputs, projectRoot);
    // photon 是唯一一条「打包成功但功能全废」的路径：修不上就必须在构建期炸掉，
    // 否则用户看到的是所有图片都被 omit。
    if (photonInterop.stats.seen > 0 && photonInterop.stats.patched === 0) {
      throw new Error("bundle-pi-core: 找到了 photon 加载模块但没匹配到兼容点，SDK 结构已变，请复核 scripts/bundle-pi-core.mjs 的 photonCjsInteropPlugin");
    }
    const totalMb = outputs.reduce((sum, key) => sum + (result.metafile.outputs[key].bytes ?? 0), 0) / 1048576;
    const modules = Object.keys(result.metafile.inputs).length;
    console.log(`bundle-pi-core: core ${coreVersion} · hostApi ${PI_CORE_HOST_API} · ${modules} modules → ${path.relative(projectRoot, outDir)} (${totalMb.toFixed(1)} MB, ${outputs.length} files)`);
    return { outDir, coreVersion, outputs };
  } finally {
    rmSync(entryDir, { recursive: true, force: true });
  }
}

/**
 * 产物语法自检（`node --check`）：esbuild 打得出来、Node 解析不了的情况
 * 真实发生过（顶层声明撞车），而它只会在**装机之后**才炸成「引擎起不来」。
 * 这一步多花 ~2s，换掉「打包绿、用户全黑」。
 */
/** 产物内容摘要（文件名 + 字节），区分「同一 SDK 版本、不同 PiForge 侧构建」。 */
function computeBuildId(files) {
  const hash = createHash("sha256");
  for (const file of [...files].sort()) {
    hash.update(path.basename(file));
    hash.update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 12);
}

function assertOutputsParse(outputs, projectRoot) {
  for (const output of outputs) {
    const file = path.resolve(projectRoot, output);
    const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (check.status === 0) continue;
    console.error(`bundle-pi-core: 产物语法不合法：${file}`);
    console.error((check.stderr || check.stdout || "").trim().split("\n").slice(0, 8).join("\n"));
    console.error("  常见原因：banner 之类注入的顶层声明与被打进来的依赖同名。");
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/gu, "/")}` || process.argv[1]?.endsWith("bundle-pi-core.mjs")) {
  await bundlePiCore();
}
