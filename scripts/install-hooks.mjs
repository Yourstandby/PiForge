#!/usr/bin/env node
/**
 * 把 `core.hooksPath` 指到 `.githooks`，让 pre-commit / pre-push 自动生效。
 *
 * 为什么用 .githooks 而不是 husky：零依赖（本仓库没有 husky/lefthook），且
 * `git config core.hooksPath` 是每个 clone 一次性的动作 —— 由本脚本显式做，
 * 新环境复制 `npm ci && npm run setup:hooks` 两句就够。
 *
 * 两个钩子各管一段：
 *   - pre-commit：跑 `verify --precommit`（lint / typecheck / 相关单测）；
 *   - pre-push：跑 `check-mergeable`（和 origin/main 合得上吗），
 *     拦的是「PR 推上去才发现冲突」这类只有几天后才会疼的问题。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS = ["pre-commit", "pre-push"];

const missing = HOOKS.filter((name) => !existsSync(path.join(repoRoot, ".githooks", name)));
if (missing.length > 0) {
  console.error(`install-hooks: missing ${missing.map((name) => `.githooks/${name}`).join(", ")}`);
  process.exit(1);
}

// Windows 上 chmod 是空操作，真正的可执行位要写进 git index。
for (const name of HOOKS) {
  try {
    chmodSync(path.join(repoRoot, ".githooks", name), 0o755);
  } catch {
    // Windows 上没有 POSIX 权限位，忽略
  }
}

const git = (args) => spawnSync("git", args, { cwd: repoRoot, stdio: "inherit" });
if (git(["config", "core.hooksPath", ".githooks"]).status !== 0) process.exit(1);
for (const name of HOOKS) {
  if (git(["update-index", "--add", "--chmod=+x", `.githooks/${name}`]).status !== 0) process.exit(1);
}

console.log("install-hooks: core.hooksPath = .githooks（pre-commit 跑 verify，pre-push 跑 check:mergeable）");
