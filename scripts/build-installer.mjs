#!/usr/bin/env node
/**
 * electron-builder launcher with the Windows NSIS Job Object workaround
 * preloaded. Keeps `npm run dist` cross-platform: the patch is a no-op outside
 * Windows.
 *
 * 所有打包入口（`pack` / `pack:mac` / `dist` / `dist:mac`）都从这里过，因为这里是
 * 唯一能保证两件事的地方：
 *   1. 打包锁 —— 两个 electron-builder 同时往 `release/` 写会把 `app.asar` 写坏
 *      （长度全对、内容错位、双击没反应），见 scripts/lib/pack-lock.mjs；
 *   2. 先清掉上次的 unpacked 目录，半成品 asar 不会被下一次 `--dir` 复用。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHeapFloor, nodeChildEnv } from "./lib/node-env.mjs";
import { acquirePackLock, cleanUnpackedOutputs } from "./lib/pack-lock.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(projectRoot, "node_modules", "electron-builder", "out", "cli", "cli.js");
const patch = join(projectRoot, "scripts", "patch-nsis-job-object.cjs");
const releaseDir = join(projectRoot, "release");
if (!existsSync(cli)) {
  console.error(`electron-builder CLI not found: ${cli}`);
  process.exit(1);
}

// electron-builder 自身要吃掉几百 MB，宿主注入的 192MB 堆会让它中途 heap OOM：
// 先按 node-env 抬高，再把 NSIS 补丁挂在 NODE_OPTIONS 上。
const floor = ensureHeapFloor();
if (floor.restarted) process.exit(floor.status ?? 1);
const childEnv = nodeChildEnv(process.env);
const nodeOptions = [childEnv.NODE_OPTIONS, `--require=${patch}`].filter(Boolean).join(" ");

let lock;
try {
  lock = acquirePackLock(releaseDir);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
// 打断/崩溃也要把锁放掉，否则下一次打包要人工删锁。
const releaseLock = () => lock?.release();
for (const signal of ["exit", "SIGINT", "SIGTERM"]) process.once(signal, releaseLock);

try {
  cleanUnpackedOutputs(releaseDir, { log: console.log });
  const result = spawnSync(process.execPath, [cli, "--publish", "never", ...process.argv.slice(2)], {
    cwd: projectRoot,
    stdio: "inherit",
    env: { ...childEnv, NODE_OPTIONS: nodeOptions },
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
} finally {
  releaseLock();
}
