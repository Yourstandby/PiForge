#!/usr/bin/env node
/**
 * electron-builder launcher with the Windows NSIS Job Object workaround
 * preloaded. Keeps `npm run dist` cross-platform: the patch is a no-op outside
 * Windows.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHeapFloor, nodeChildEnv } from "./lib/node-env.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(projectRoot, "node_modules", "electron-builder", "out", "cli", "cli.js");
const patch = join(projectRoot, "scripts", "patch-nsis-job-object.cjs");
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
