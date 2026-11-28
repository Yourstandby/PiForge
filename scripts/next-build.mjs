#!/usr/bin/env node
/**
 * `next build` 的两套模式（P1-4）。
 *
 *   node scripts/next-build.mjs               # 默认：静态导出 → `out/`（Electron piforge:// 直出）
 *   node scripts/next-build.mjs --standalone  # 回退：Next standalone → `.next/standalone`
 *
 * ⚠️ **顺序约束：静态导出必须在 standalone 之前跑**。Next 的 export 构建会清理
 * `.next/`，实测会把 `.next/standalone`（裁剪后的 node_modules + agent-host 入口）
 * 整棵树删掉。所以 `pack` / `dist` 是 `build:static && build:standalone`；
 * 反过来会得到"壳能开、引擎起不来"的安装包。打包冒烟
 * （`smoke-packaged-static.mjs`）会断言 `resources/standalone/agent-host/index.js`
 * 存在，顺序写错时立刻失败（本轮就是这么发现的）。
 *
 * 为什么要有 wrapper：`PIFORGE_NEXT_STANDALONE=1 next build` 在 Windows 的
 * cmd/PowerShell 下写法不一致（项目不引入 cross-env），用一个小的 node wrapper
 * 就能两端一致，也避免把环境变量写进 package.json 的一长串命令里。
 *
 * 两套产物目录互不覆盖：静态导出用 `.next-static`，standalone 用 `.next`
 * （见 next.config.ts 的 distDir）。
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { buildDirs } from "./lib/build-dirs.mjs";
import { ensureHeapFloor, heapMbFromEnv, nodeChildEnv } from "./lib/node-env.mjs";
import { checkStaticExport } from "./lib/static-export-check.mjs";

const standalone = process.argv.includes("--standalone");
const repoRoot = process.cwd();
const dirs = buildDirs(repoRoot);
const relOut = path.relative(repoRoot, dirs.out).split(path.sep).join("/");
const relDist = path.relative(repoRoot, dirs.nextStatic).split(path.sep).join("/");

const nextBin = path.join(repoRoot, "node_modules", "next", "dist", "bin", "next");
if (!existsSync(nextBin)) {
  console.error("next-build: next is not installed (npm install)");
  process.exit(1);
}

// 宿主（pi）会给子进程设 NODE_OPTIONS=--max-old-space-size=192，next build 的类型检查
// 会直接 FATAL heap OOM。统一走 node-env：剥掉内存类 flag 再抬高（PIFORGE_BUILD_HEAP_MB 可覆盖）。
const floor = ensureHeapFloor({ floorMb: Number(process.env.PIFORGE_BUILD_HEAP_MB ?? heapMbFromEnv(process.env)) });
if (floor.restarted) process.exit(floor.status ?? 1);
const env = nodeChildEnv(process.env, { heapMb: Number(process.env.PIFORGE_BUILD_HEAP_MB ?? heapMbFromEnv(process.env)) });
if (standalone) {
  env.PIFORGE_NEXT_STANDALONE = "1";
} else {
  delete env.PIFORGE_NEXT_STANDALONE;
}

const result = spawnSync(process.execPath, [nextBin, "build"], {
  cwd: repoRoot,
  env,
  stdio: "inherit",
});
if (result.status !== 0) process.exit(result.status ?? 1);

if (!standalone) {
  /**
   * `output: "export"` 的产物目录跟 `distDir` 走：设了 `.next-static` 之后，
   * Next 16 会把 HTML/`_next` 直接写进 `.next-static/`，**不再**写 `out/`。
   *
   * 这个坑踩过一次：`out/` 停留在旧构建上，打包出来跑的是几小时前的 UI。
   * 所以这里显式同步，同步后用共享的检查模块（scripts/lib/static-export-check.mjs）
   * 校验"chunk 名单一致 + index.html 新鲜 + 入口脚本存在"，与 CI 的
   * `npm run smoke:static-fresh` 用**同一份**判定逻辑。
   */
  const distDir = dirs.nextStatic;
  const outDir = dirs.out;
  const exportDir = existsSync(path.join(distDir, "index.html")) ? distDir : outDir;
  if (!existsSync(path.join(exportDir, "index.html"))) {
    console.error(`next-build: static export produced no index.html (checked ${relDist}/ and ${relOut}/)`);
    process.exit(1);
  }
  if (exportDir !== outDir) {
    rmSync(outDir, { recursive: true, force: true });
    cpSync(exportDir, outDir, { recursive: true, force: true });
  }
  const check = checkStaticExport({ repoRoot, maxAgeMs: 10 * 60 * 1000 });
  if (!check.ok) {
    console.error("next-build: 静态导出自检失败");
    for (const problem of check.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(
    `next-build: static export ready → ${relOut}/ (${check.details.chunkCount ?? "?"} chunks, ` +
      `index.html ${check.details.ageSeconds}s old)`,
  );
} else {
  if (!existsSync(path.join(dirs.nextStandalone, "standalone", "server.js"))) {
    console.error(`next-build: standalone build missing ${path.relative(repoRoot, dirs.nextStandalone)}/standalone/server.js`);
    process.exit(1);
  }
  console.log("next-build: standalone build ready → .next/standalone");
}
