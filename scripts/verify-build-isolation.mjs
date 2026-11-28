#!/usr/bin/env node
/**
 * 并行构建隔离的真实验收：同一个 checkout 里同时跑两个不同 tag 的静态构建，
 * 断言两份产物都齐全且互不覆盖。
 *
 *   node scripts/verify-build-isolation.mjs           # 断言目录规则（秒级，默认）
 *   node scripts/verify-build-isolation.mjs --build   # 真跑两次 next build（几分钟）
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildDirs } from "./lib/build-dirs.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wantBuild = process.argv.includes("--build");
const tags = ["iso-a", "iso-b"];
const dirs = tags.map((tag) => buildDirs(repoRoot, { PIFORGE_BUILD_TAG: tag }));

let failed = false;
for (const dir of dirs) {
  if (dir.out === dirs[0].out && dir.tag !== dirs[0].tag) {
    console.error("verify-build-isolation: 两个 tag 的 out 目录相同");
    failed = true;
  }
}
if (new Set(dirs.map((dir) => dir.out)).size !== dirs.length) failed = true;
if (new Set(dirs.map((dir) => dir.nextStatic)).size !== dirs.length) failed = true;
if (failed) process.exit(1);
console.log(`verify-build-isolation: 目录规则 OK → ${dirs.map((dir) => path.relative(repoRoot, dir.out)).join(" / ")}`);

if (!wantBuild) {
  console.log("verify-build-isolation: 未加 --build，跳过真实构建");
  process.exit(0);
}

function runBuild(tag) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(repoRoot, "scripts", "next-build.mjs")], {
      cwd: repoRoot,
      env: { ...process.env, PIFORGE_BUILD_TAG: tag },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ tag, code, output }));
  });
}

const results = await Promise.all(tags.map(runBuild));
for (const result of results) {
  const dir = buildDirs(repoRoot, { PIFORGE_BUILD_TAG: result.tag });
  const index = path.join(dir.out, "index.html");
  const ok = result.code === 0 && existsSync(index);
  console.log(`${ok ? "✓" : "✗"} build ${result.tag} exit=${result.code} index.html=${existsSync(index)}`);
  if (!ok) {
    failed = true;
    console.error(result.output.split("\n").slice(-20).join("\n"));
  }
}
process.exit(failed ? 1 : 0);
