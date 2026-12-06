#!/usr/bin/env node
/**
 * 并行构建隔离的真实验收：同一个 checkout 里同时跑两个不同 tag 的静态构建，
 * 断言两份产物都齐全且互不覆盖。
 *
 *   node scripts/verify-build-isolation.mjs           # 断言目录规则（秒级，默认）
 *   node scripts/verify-build-isolation.mjs --build   # 真跑两次 next build（几分钟）
 *
 * ⚠️ 实测结论（2026-xx）：Next 16 在同一项目目录里**拒绝并发 build**
 *   （`Another next build process is already running.`，与 distDir 是否不同无关）。
 *   所以 tag 隔离解决的是「产物互相覆盖」，不是「同一目录真并行」。
 *   要真并行构建，必须各自独立的 checkout（orchestrator 的 worktree worker）。
 *   本脚本 --build 因此**顺序**跑两个 tag，断言两份产物都还在（证明没有互相清目录）。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildDirs } from "./lib/build-dirs.mjs";
import { ensureHeapFloor, nodeChildEnv } from "./lib/node-env.mjs";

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
    const env = nodeChildEnv({ ...process.env, PIFORGE_BUILD_TAG: tag });
    const child = spawn(process.execPath, [path.join(repoRoot, "scripts", "next-build.mjs")], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ tag, code, output }));
  });
}

// 顺序执行：Next 的全局构建锁不允许同一目录并发（见文件头说明）。
const results = [];
for (const tag of tags) results.push(await runBuild(tag));
for (const result of results) {
  const dir = buildDirs(repoRoot, { PIFORGE_BUILD_TAG: result.tag });
  const index = path.join(dir.out, "index.html");
  const ok = result.code === 0 && existsSync(index);
  console.log(`${ok ? "✓" : "✗"} build ${result.tag} exit=${result.code} index.html=${existsSync(index)}`);
  // 后一次构建不许清掉前一次的产物（这正是并行会话互相踩的故障）。
  for (const done of results.slice(0, -1)) {
    const doneDir = buildDirs(repoRoot, { PIFORGE_BUILD_TAG: done.tag });
    if (!existsSync(path.join(doneDir.out, "index.html"))) {
      console.error(`verify-build-isolation: ${result.tag} 的构建清掉了 ${path.relative(repoRoot, doneDir.out)}/`);
      failed = true;
    }
  }
  if (!ok) {
    failed = true;
    console.error(result.output.split("\n").slice(-20).join("\n"));
  }
}
process.exit(failed ? 1 : 0);
