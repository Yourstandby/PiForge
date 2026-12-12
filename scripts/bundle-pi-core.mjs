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
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { build } from "esbuild";
import { buildDirs } from "./lib/build-dirs.mjs";
import { PI_CORE_ENTRIES, PI_CORE_HOST_API } from "./lib/pi-core-entries.mjs";

/** SDK 用 `new URL("./x", import.meta.url)` 定位的兄弟文件 —— 必须落在 pi-core/ 里。 */
const PI_CORE_ASSETS = [
  ["node_modules/@earendil-works/pi-coding-agent/dist/utils/image-resize-worker.js", "image-resize-worker.js"],
  ["node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/codemode-worker.js", "codemode-worker.js"],
  ["node_modules/@earendil-works/pi-coding-agent/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "photon_rs_bg.wasm"],
  ["node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm", "photon_rs_bg.wasm"],
];

const PI_CORE_PACKAGE = "@earendil-works/pi-coding-agent";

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
      banner: {
        js: [
          'import { createRequire as __piforgeCreateRequire } from "node:module"; const require = __piforgeCreateRequire(import.meta.url);',
          'import { fileURLToPath as __piforgeFileURLToPath } from "node:url"; const __dirname = __piforgeFileURLToPath(new URL(".", import.meta.url));',
        ].join("\n"),
      },
    });

    for (const [from, to] of PI_CORE_ASSETS) {
      const source = path.join(projectRoot, from);
      if (!existsSync(source)) continue;
      const target = path.join(outDir, to);
      if (existsSync(target)) continue;
      cpSync(source, target);
    }

    const meta = {
      core: coreVersion,
      /** host 侧调用面版本：不匹配就拒绝加载（新核心 + 旧 host 会静默出错）。 */
      hostApi: PI_CORE_HOST_API,
      builtAt: new Date().toISOString(),
    };
    writeFileSync(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    const outputs = Object.keys(result.metafile.outputs).filter((key) => key.endsWith(".mjs") || key.endsWith(".js"));
    const totalMb = outputs.reduce((sum, key) => sum + (result.metafile.outputs[key].bytes ?? 0), 0) / 1048576;
    const modules = Object.keys(result.metafile.inputs).length;
    console.log(`bundle-pi-core: core ${coreVersion} · hostApi ${PI_CORE_HOST_API} · ${modules} modules → ${path.relative(projectRoot, outDir)} (${totalMb.toFixed(1)} MB, ${outputs.length} files)`);
    return { outDir, coreVersion, outputs };
  } finally {
    rmSync(entryDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/gu, "/")}` || process.argv[1]?.endsWith("bundle-pi-core.mjs")) {
  await bundlePiCore();
}
