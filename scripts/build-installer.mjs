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
 *   2. 先清掉上次的 unpacked 目录，半成品 asar 不会被下一次 `--dir` 复用；
 *      目录被正在运行的 PiForge 占用时改名绕开，不让打包死在一个 EPERM 上。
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
/**
 * 输出目录可由 `PIFORGE_PACK_OUTPUT` 覆盖（相对项目根）。
 *
 * 存在的唯一理由：`release/win-unpacked` 被**正在运行的旧版 PiForge.exe** 映射着时
 * Windows 不允许删除，cleanUnpackedOutputs 会改名绕开，但改名同样 EBUSY（exe 与 dll
 * 在被映射的目录里连重命名都做不了）。此时人既想验证新包、又不想关掉正开着的应用，
 * 就换一个目录出包 —— 这比「先关应用」轻，也比「直接改 release/」安全（不碰旧包）。
 *
 * 只换输出目录，不动打包锁的语义：锁跟着输出目录走，两个不同目录并行打包互不阻塞
 * （它们写的是两棵不相交的树）。
 */
const releaseDir = resolve(projectRoot, process.env.PIFORGE_PACK_OUTPUT ?? "release");
const outputOverride = process.env.PIFORGE_PACK_OUTPUT
  ? ["--config.directories.output=" + releaseDir]
  : [];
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
} catch (error) {
  // 目录被占用（多半是上一次打包出来的 PiForge.exe 还开着）：给出可操作提示，不甩栈。
  console.error(error instanceof Error ? error.message : String(error));
  releaseLock();
  process.exit(1);
}

try {
  const result = spawnSync(process.execPath, [cli, "--publish", "never", ...outputOverride, ...process.argv.slice(2)], {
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
