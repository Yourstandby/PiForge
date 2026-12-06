#!/usr/bin/env node
/**
 * 裁掉 standalone/node_modules 里的死重，只留**运行期真要按路径读文件**的包。
 *
 * 为什么不能整棵删（第一版就是这么干的，代价是当天把正在跑的 codemode 弄挂了）：
 *   host.mjs 是 esbuild 单文件 bundle，静态 import 全内联；但"按路径读文件"的依赖
 *   绕不过去 —— codemode 沙箱要 `quickjs-wasi/quickjs.wasm`。这类缺失在构建期
 *   不报错，只在运行到某个功能时 ENOENT。
 *
 * 所以策略是白名单：列出的路径保留，其余全删。往白名单加东西必须能说出
 * "哪个功能会读它"。
 *
 * 用法：node scripts/prune-standalone-modules.mjs <standaloneDir>
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import process from "node:process";

/** 运行期要读文件的白名单（相对 node_modules 的路径）。 */
export const KEEP = [
  // codemode 沙箱的 QuickJS 运行时（wasm 由 quickjs-wasi 按路径读）。
  "quickjs-wasi/quickjs.wasm",
  // pi-tui 终端渲染的原生 prebuild（跨平台的另外几份直接扔掉）。
  "@earendil-works/pi-tui/native",
  // 图片缩放：sharp 的 .node 是 dlopen 进来的，bundle 内联不了。
  "sharp",
  "@img/sharp-win32-x64",
];

function dirSize(path) {
  let total = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        try {
          total += statSync(full).size;
        } catch {
          // 读不到大小按 0 算，不影响裁剪决定。
        }
      }
    }
  }
  return total;
}

/** 只保留 pathParts 描述的那一条分支，兄弟节点全删。 */
function pruneSiblings(dir, pathParts, depth) {
  if (depth >= pathParts.length) return;
  const keep = pathParts[depth];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === keep) {
      if (entry.isDirectory()) pruneSiblings(join(dir, entry.name), pathParts, depth + 1);
      continue;
    }
    rmSync(join(dir, entry.name), { recursive: true, force: true });
  }
}

export default function pruneStandaloneModules(standaloneDir, keep = KEEP) {
  const modulesDir = join(standaloneDir, "node_modules");
  if (!existsSync(modulesDir)) return { removedBytes: 0, kept: [] };
  const before = dirSize(modulesDir);
  const keepTop = new Set(keep.map((entry) => entry.split("/")[0]));

  for (const name of readdirSync(modulesDir)) {
    if (keepTop.has(name)) continue;
    rmSync(join(modulesDir, name), { recursive: true, force: true });
  }

  const kept = [];
  for (const entry of keep) {
    const parts = entry.split("/");
    const target = join(modulesDir, ...parts);
    if (!existsSync(target)) continue;
    if (parts.length > 1) {
      // 父包里除目标分支外的东西也删掉（例如 pi-tui 整包只剩 native/）。
      pruneSiblings(join(modulesDir, parts[0]), relative(join(modulesDir, parts[0]), target).split(/[\\/]/), 0);
    }
    kept.push(entry);
  }

  const after = dirSize(modulesDir);
  return { removedBytes: before - after, kept };
}

const invokedDirectly = process.argv[1]?.endsWith("prune-standalone-modules.mjs");
if (invokedDirectly) {
  const target = process.argv[2];
  if (!target) {
    console.error("用法：node scripts/prune-standalone-modules.mjs <standaloneDir>");
    process.exit(1);
  }
  const result = pruneStandaloneModules(target);
  console.log(
    `prune-standalone-modules: 节省 ${Math.round(result.removedBytes / 1024 / 1024)} MB，保留 ${result.kept.join(", ") || "（空）"}`,
  );
}
