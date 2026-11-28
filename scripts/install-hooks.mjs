#!/usr/bin/env node
/**
 * 把 `core.hooksPath` 指到 `.githooks`，让 pre-commit 自动跑 `verify --precommit`。
 *
 * 为什么用 .githooks 而不是 husky：零依赖（本仓库没有 husky/lefthook），且
 * `git config core.hooksPath` 是每个 clone 一次性的动作 —— 由本脚本显式做，
 * 新环境复制 `npm ci && npm run setup:hooks` 两句就够。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hook = path.join(repoRoot, ".githooks", "pre-commit");

if (!existsSync(hook)) {
  console.error(`install-hooks: missing ${path.relative(repoRoot, hook)}`);
  process.exit(1);
}

// Windows 上 chmod 是空操作，真正的可执行位要写进 git index。
try {
  chmodSync(hook, 0o755);
} catch {
  // Windows 上没有 POSIX 权限位，忽略
}

const git = (args) => spawnSync("git", args, { cwd: repoRoot, stdio: "inherit" });
if (git(["config", "core.hooksPath", ".githooks"]).status !== 0) process.exit(1);
if (git(["update-index", "--add", "--chmod=+x", ".githooks/pre-commit"]).status !== 0) process.exit(1);

console.log("install-hooks: core.hooksPath = .githooks（pre-commit 会跑 verify --precommit）");
