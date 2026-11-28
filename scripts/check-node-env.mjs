#!/usr/bin/env node
/**
 * 「node 堆上限」防线的回归守卫（`npm run check:node-env`，在 verify 每个档位的第一位）。
 *
 * 三层防线（详见 scripts/lib/node-env.mjs）任何一层被改坏就退出 1：
 *   1. 仓库根 `.npmrc` 的 `node-options=` —— 覆盖所有 `npm run *`；
 *   2. 重型入口脚本必须调 `ensureHeapFloor()` —— 覆盖绕过 npm 的直接调用；
 *   3. `scripts/` 里 spawn node 子进程时不许裸继承 `process.env` —— 覆盖自研子进程。
 *
 * 加新脚本时如果第 3 条报红：改用 `nodeChildEnv()`；确实必须原样继承（例如 spawn 的
 * 是打包好的 exe 而不是 node），把它加进下面的 ALLOW 并写清理由。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { MIN_SAFE_HEAP_MB } from "./lib/node-env.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];

/** 必须自愈的重型入口（跑 tsc / next build / 全量 test / electron-builder 这条线）。 */
const ENTRY_SCRIPTS = [
  "scripts/verify.mjs",
  "scripts/next-build.mjs",
  "scripts/build-agent-host.mjs",
  "scripts/build-installer.mjs",
  "scripts/dev.mjs",
];

/** 允许裸继承 env 的脚本 → 理由。 */
const ALLOW_RAW_ENV = new Map([
  ["scripts/measure-packaged.mjs", "spawn 的是打包后的 exe，不是 node 进程"],
  ["scripts/smoke-packaged-fleet-ui.mjs", "spawn 的是打包后的 exe，不是 node 进程"],
  ["scripts/run-electron.mjs", "spawn 的是 Electron 二进制，堆由主进程自己管"],
]);

// ── 第 1 层：.npmrc ────────────────────────────────────────────────────────────
const npmrcPath = path.join(repoRoot, ".npmrc");
if (!existsSync(npmrcPath)) {
  problems.push(".npmrc 不存在：npm run * 会继承宿主注入的 192MB 堆");
} else {
  const raw = readFileSync(npmrcPath, "utf8");
  const match = /^\s*node-options\s*=\s*(.+)$/m.exec(raw);
  if (!match) {
    problems.push(".npmrc 缺 node-options=（npm 不会给 lifecycle script 设堆上限）");
  } else {
    const heap = /--max-old-space-size=(\d+)/.exec(match[1]);
    if (!heap) problems.push(`.npmrc 的 node-options 没给 --max-old-space-size：${match[1].trim()}`);
    else if (Number(heap[1]) < MIN_SAFE_HEAP_MB) {
      problems.push(`.npmrc 的堆上限 ${heap[1]}MB < ${MIN_SAFE_HEAP_MB}MB，tsc 全量跑不完`);
    }
  }
}

// ── 第 2 层：入口自愈 ─────────────────────────────────────────────────────────
for (const rel of ENTRY_SCRIPTS) {
  const file = path.join(repoRoot, rel);
  if (!existsSync(file)) {
    problems.push(`入口脚本不存在：${rel}`);
    continue;
  }
  if (!readFileSync(file, "utf8").includes("ensureHeapFloor(")) {
    problems.push(`${rel} 没调 ensureHeapFloor()：直接 node 跑时会继承小堆`);
  }
}

// ── 第 3 层：spawn 时裸继承 env ───────────────────────────────────────────────
const SPAWN_ENV = /env:\s*(?:\{\s*)?(?:\.\.\.process\.env|process\.env)/;
const WRAPPED = /nodeChildEnv\(|hostChildEnv\(|sanitizeNodeOptions\(|ensureHeapFloor\(/;
const SKIP_DIRS = new Set(["node_modules", "agent-host", "hotfix"]);

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(full);
      continue;
    }
    if (!name.endsWith(".mjs") || name.endsWith(".test.mjs")) continue;
    const rel = path.relative(repoRoot, full).split(path.sep).join("/");
    if (rel === "scripts/check-node-env.mjs") continue;
    if (ALLOW_RAW_ENV.has(rel)) continue;
    const lines = readFileSync(full, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (!SPAWN_ENV.test(lines[i])) continue;
      // 允许：同一个 spawn 调用里已经用 nodeChildEnv/hostChildEnv 包过（往前看 8 行）
      const window = lines.slice(Math.max(0, i - 8), i + 1).join("\n");
      if (WRAPPED.test(window)) continue;
      problems.push(`${rel}:${i + 1} spawn 时裸继承 process.env —— 改用 nodeChildEnv()`);
    }
  }
}
walk(path.join(repoRoot, "scripts"));

if (problems.length > 0) {
  console.error("check-node-env: 堆上限防线被破坏");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("  说明见 scripts/lib/node-env.mjs 顶部注释。");
  process.exit(1);
}
console.log("check-node-env: 三层防线 OK（.npmrc / 入口自愈 / 子进程 env）");
