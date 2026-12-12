/**
 * Copy the compiled Agent Host into the Next.js standalone output.
 *
 * Layout under resources/standalone:
 *
 *   agent-host/
 *     index.js                  <- stable wrapper imported by Electron Main
 *     package.json              <- { "type": "module" }
 *     agent-host/*.js           <- compiled host entry/server
 *     contract/*.js             <- compiled typed contract
 *     lib/*.js                  <- shared policy/config modules
 *   node_modules/               <- resolved by Node walking up from agent-host
 *
 * The host deliberately shares standalone/node_modules: duplicating the Pi SDK
 * closure inside agent-host/node_modules would double the installer size.
 */
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PI_CORE_ENTRIES } from "./lib/pi-core-entries.mjs";

const projectRoot = process.cwd();
const distDir = join(projectRoot, "agent-host", "dist");
const standaloneDir = join(projectRoot, ".next", "standalone");
const targetDir = join(standaloneDir, "agent-host");
const standaloneNodeModules = join(standaloneDir, "node_modules");

if (!existsSync(join(distDir, "agent-host", "index.js"))) {
  console.error("ensure-standalone-agent-host: missing agent-host/dist (run npm run build:agent-host)");
  process.exit(1);
}
if (!existsSync(standaloneDir)) {
  console.error("ensure-standalone-agent-host: .next/standalone not found (run next build)");
  process.exit(1);
}

rmSync(targetDir, { recursive: true, force: true });
cpSync(distDir, targetDir, {
  recursive: true,
  force: true,
  filter: (source) => !source.endsWith(".tsbuildinfo"),
});

// The whole tree is ESM; the nearest package.json governs every emitted file.
writeFileSync(
  join(targetDir, "package.json"),
  `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
  "utf8",
);

// Stable entry point.
//
// 优先用单文件 bundle（冷启动证据见 bench/startup_stats.py：ESM 图 3.1–3.5 s →
// 单文件 0.70–0.74 s）。wrapper 只做一件事：把 bundle 里丢掉的包目录信息补回去
// （Pi SDK 的 `getPackageDir()` 从 `import.meta.url` 往上找 `package.json`）。
const bundleDir = join(projectRoot, "agent-host", "bundle");
const hasBundle = existsSync(join(bundleDir, "host.mjs"));
if (hasBundle) {
  cpSync(bundleDir, targetDir, { recursive: true, force: true });
}

const bundleWrapper = `import { existsSync, readFileSync } from "node:fs";

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sdkDir = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "@earendil-works", "pi-coding-agent");
if (!process.env.PI_PACKAGE_DIR && existsSync(join(sdkDir, "package.json"))) {
  process.env.PI_PACKAGE_DIR = sdkDir;
}

// 当前生效的核心版本：pi-core/ 可能就是指向 userData 里已装版本的链接，
// 读它的 meta.json 即可（链接会自然解析到目标）。host 侧据此显示真实版本。
try {
  const meta = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "pi-core", "meta.json"), "utf8"));
  if (meta && typeof meta.core === "string") process.env.PIFORGE_PI_CORE_ACTIVE_VERSION = meta.core;
} catch {
  // 没有 pi-core（旧产物）就退回构建注入的版本
}

await import("./host.mjs");
`;

// Fallback: nested tree keeps the original relative imports (../contract, ../lib) valid.
writeFileSync(
  join(targetDir, "index.js"),
  hasBundle ? bundleWrapper : 'import "./agent-host/index.js";\n',
  "utf8",
);

// Pi SDK 的文档与示例：系统提示会把 `getDocsPath()/getExamplesPath()` 的绝对路径
// 交给模型（"read docs/extensions.md"）。打包后 SDK 被 esbuild 内联进 host.mjs，
// docs 不跟着走，那几行提示就是死链——模型每次查证都得先撞一次 ENOENT。
// getPackageDir() 打包后回落到本目录（同目录有 package.json），所以把可读文本
// 复制到这里即可对上提示里的路径。图片/wasm 剔除，只留 markdown 与示例源码。
const piPackageDir = join(projectRoot, "node_modules", "@earendil-works", "pi-coding-agent");
const isReadableDocAsset = (source) => !/\.(png|jpe?g|gif|webp|wasm)$/iu.test(source);
if (existsSync(join(piPackageDir, "docs", "codemode.md"))) {
  for (const [from, to] of [
    [join(piPackageDir, "docs"), join(targetDir, "docs")],
    [join(piPackageDir, "examples"), join(targetDir, "examples")],
  ]) {
    if (!existsSync(from)) continue;
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true, filter: isReadableDocAsset });
  }
  cpSync(join(piPackageDir, "README.md"), join(targetDir, "README.md"), { force: true });
  for (const relative of ["README.md", "docs/codemode.md", "docs/extensions.md"]) {
    if (!existsSync(join(targetDir, relative))) {
      console.error(`ensure-standalone-agent-host: missing Pi docs ${relative}`);
      process.exit(1);
    }
  }
} else {
  console.warn("ensure-standalone-agent-host: Pi SDK docs not found; packaged prompt will link to missing docs");
}

const requiredHostFiles = [
  "index.js",
  "agent-host/index.js",
  "agent-host/server.js",
  "contract/protocol.js",
  "lib/path-policy.js",
  "lib/mcp-config.js",
  "lib/agent-commands.js",
  "lib/desktop-settings.js",
  "lib/project-trust-desktop.js",
];
for (const relative of requiredHostFiles) {
  if (!existsSync(join(targetDir, relative))) {
    console.error(`ensure-standalone-agent-host: missing compiled file ${relative}`);
    process.exit(1);
  }
}

if (hasBundle) {
  // 核心已拆成可热替换的 pi-core/（SDK 不再进 standalone/node_modules）：
  // 少一个入口 = host.mjs 的 static import 直接 MODULE_NOT_FOUND，起不来。
  for (const name of Object.keys(PI_CORE_ENTRIES)) {
    const file = join(targetDir, "pi-core", `${name}.mjs`);
    if (!existsSync(file)) {
      console.error(`ensure-standalone-agent-host: missing pi-core entry ${name}.mjs`);
      process.exit(1);
    }
  }
  const metaPath = join(targetDir, "pi-core", "meta.json");
  if (!existsSync(metaPath)) {
    console.error("ensure-standalone-agent-host: missing pi-core/meta.json（换核心的版本校验靠它）");
    process.exit(1);
  }
} else {
  // 未打 bundle 的回退布局：仍按 node_modules 里的 SDK 树运行。
  const requiredPackages = [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-mcp",
    "typebox",
  ];
  for (const name of requiredPackages) {
    const manifest = join(standaloneNodeModules, ...name.split("/"), "package.json");
    if (!existsSync(manifest)) {
      console.error(`ensure-standalone-agent-host: missing runtime package ${name}`);
      process.exit(1);
    }
  }
}

console.log("ensure-standalone-agent-host: copied Agent Host runtime and verified Pi dependencies");
