#!/usr/bin/env node
/**
 * 推之前先问一句：这条分支和 base 还合得上吗？
 *
 * 为什么要这个脚本：GitHub 上的 PR 变成「Merge conflicts」不是推的那一刻才发生的，
 * 而是推的时候就已经知道了 —— 只是没人问。等发现时，冲突已经堆了几天、几十个提交，
 * 排查成本比当场 merge 一次高一个量级。常见触发方式是**squash 合并后继续用旧分支**：
 * main 上拿到的是一个压缩后的新提交，分支上的原提交和它没有祖先关系，同一批文件
 * 于是「双方都改过」，每次再合并都冲突同样几处。
 *
 * 用 git merge-tree --write-tree（Git 2.38+）：只算树，不碰工作区、不建临时分支，
 * 也没有合并索引残留。退出码 1 = 有冲突。
 *
 * 用法：
 *   node scripts/check-mergeable.mjs                 # 对比 origin/main
 *   node scripts/check-mergeable.mjs --base origin/dev
 *   PIFORGE_MERGE_BASE=origin/dev npm run check:mergeable
 *
 * 缺 base ref（浅克隆 / 离线 / 新 clone 没 fetch）时只警告不失败：宁可漏一次检查，
 * 也不要把推送卡在一个网络问题上。
 */
import { spawnSync } from "node:child_process";
import process from "node:process";

function git(args) {
  return spawnSync("git", args, { encoding: "utf8" });
}

/**
 * 解析 merge-tree 的冲突输出。
 *
 * 格式（--name-only）：
 *   <tree oid>
 *   <冲突文件 1>
 *   <冲突文件 2>
 * 后面可能还跟着 Auto-merging / CONFLICT 的提示行，那不属于文件列表。
 */
export function parseConflictOutput(stdout) {
  const lines = String(stdout ?? "").split("\n").map((line) => line.trim());
  const files = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (i === 0 && /^[0-9a-f]{40,64}$/.test(line)) continue; // tree oid
    if (/^(Auto-merging|CONFLICT|Merge conflict|warning:)/i.test(line)) break;
    files.push(line);
  }
  return files;
}

function readArg(argv, name, fallback) {
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1]) return argv[index + 1];
  return fallback;
}

function main() {
  const argv = process.argv.slice(2);
  const quiet = argv.includes("--quiet");
  const base = readArg(argv, "--base", process.env.PIFORGE_MERGE_BASE || "origin/main");
  const head = readArg(argv, "--head", "HEAD");

  const hasBase = git(["rev-parse", "--verify", "--quiet", base]).status === 0;
  if (!hasBase) {
    if (!quiet) {
      console.warn(`check:mergeable 跳过：本地没有 ${base}（先 git fetch origin）`);
    }
    return 0;
  }

  const result = git(["merge-tree", "--write-tree", "--name-only", base, head]);
  if (result.status === 0) {
    if (!quiet) console.log(`check:mergeable ✓ ${head} 可以干净地合并进 ${base}`);
    return 0;
  }
  if (result.status !== 1) {
    // 2 = 用法/环境错误（Git 太老、对象缺失）。不把环境问题当冲突。
    console.warn(`check:mergeable 无法判定（git merge-tree 退出码 ${result.status}）`);
    return 0;
  }

  const files = parseConflictOutput(result.stdout);
  console.error(`✖ ${head} 与 ${base} 有冲突${files.length ? `（${files.length} 个文件）` : ""}：`);
  for (const file of files) console.error(`  - ${file}`);
  console.error("");
  console.error("处理方式：git fetch origin && git merge " + base + "（解完再推）");
  console.error("确有必要强推：git push --no-verify");
  return 1;
}

// 直接跑才算检查：被 test 里 import 时不该执行 main。
if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/check-mergeable.mjs")) {
  process.exit(main());
}
