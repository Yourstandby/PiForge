#!/usr/bin/env node
/**
 * 越界预检：并行会话 / 子 agent 提交前跑一遍，确认只改了自己声明的路径。
 *
 * 声明来源（二选一）：
 *   AGENT_SCOPE="lib/, agent-host/agent-host.ts"          # 目录前缀或具体文件，逗号分隔
 *   .pi/agent-scope.json = {"owner":"agent-3","paths":[...],"deny":[...],"maxLines":400}
 *
 * 未声明时打印提示并 exit 0（CI 里没有声明，不能假红）；加 --require 时未声明算失败。
 *
 * 纯函数导出来是为了可测：`check-diff-scope.test.mjs` 锁住"越界/deny/行数预算"的判定。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const DEFAULT_MAX_LINES = 400;
export const HARD_MAX_LINES = 800;

/** 永远不许碰的东西：构建产物、锁文件、发布产物、CI 配置。 */
export const DENY_PATTERNS = [
  /^release\//,
  /^out(-[^/]+)?\//,
  /^\.next(-[^/]+)?(-static)?\//,
  /^\.next-static(-[^/]+)?\//,
  /^agent-host\/(dist|bundle)(-[^/]+)?\//,
  /^electron\/dist\//,
  /^node_modules\//,
  /^tmp\//,
  /^\.git\//,
  /(^|\/)package-lock\.json$/,
  /\.lock$/,
  /^\.github\//,
];

export function parseScopeEnv(value) {
  const paths = String(value ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/\\/g, "/").replace(/\/+$/, ""))
    .filter(Boolean);
  if (paths.length === 0) return null;
  return { owner: "AGENT_SCOPE", paths, deny: [], maxLines: DEFAULT_MAX_LINES, source: "env" };
}

export function parseScopeFile(raw, source = ".pi/agent-scope.json") {
  const parsed = JSON.parse(raw);
  const paths = Array.isArray(parsed.paths)
    ? parsed.paths
        .map((entry) => String(entry).trim().replace(/\\/g, "/").replace(/\/+$/, ""))
        .filter(Boolean)
    : [];
  if (paths.length === 0) throw new Error(`${source} 缺少 paths`);
  const deny = Array.isArray(parsed.deny) ? parsed.deny.map((entry) => String(entry).trim()).filter(Boolean) : [];
  return {
    owner: String(parsed.owner ?? "unknown"),
    paths,
    deny,
    maxLines: Number.isFinite(parsed.maxLines) ? Number(parsed.maxLines) : DEFAULT_MAX_LINES,
    source,
  };
}

export function loadScope({ repoRoot, env = process.env } = {}) {
  const fromEnv = parseScopeEnv(env.AGENT_SCOPE);
  if (fromEnv) return fromEnv;
  const file = path.join(repoRoot ?? process.cwd(), ".pi", "agent-scope.json");
  if (!existsSync(file)) return null;
  return parseScopeFile(readFileSync(file, "utf8"), ".pi/agent-scope.json");
}

export function isDenied(file, extraDeny = []) {
  const normalized = String(file).replace(/\\/g, "/");
  if (DENY_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  return extraDeny.some((entry) => matchesPath(normalized, entry));
}

/** 目录前缀（以 / 结尾或纯目录名）或具体文件；普通路径按"文件或目录前缀"都算命中。 */
export function matchesPath(file, entry) {
  const normalized = String(file).replace(/\\/g, "/");
  const target = String(entry).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!target) return false;
  return normalized === target || normalized.startsWith(`${target}/`);
}

export function classify(files, scope) {
  const allowed = [];
  const violations = [];
  for (const file of files) {
    if (isDenied(file, scope.deny)) {
      violations.push({ file, reason: "deny", detail: "构建产物/锁文件/CI 配置不许改" });
      continue;
    }
    if (scope.paths.some((entry) => matchesPath(file, entry))) {
      allowed.push(file);
      continue;
    }
    violations.push({ file, reason: "out-of-scope", detail: `不在 ${scope.owner} 声明的路径内` });
  }
  return { allowed, violations };
}

/** `git diff --numstat` 的文本 → 新增+删除总行数。 */
export function sumNumstat(text) {
  let lines = 0;
  for (const row of String(text).split("\n")) {
    const [added, removed] = row.trim().split(/\s+/);
    if (!/^\d+$/.test(added ?? "")) continue; // 二进制文件是 "-	-"
    lines += Number(added) + Number(removed ?? 0);
  }
  return lines;
}

function git(repoRoot, args) {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function changedFiles(repoRoot) {
  const names = new Set();
  for (const args of [
    ["diff", "--name-only", "HEAD"],
    ["diff", "--name-only", "--cached"],
    ["ls-files", "--others", "--exclude-standard"],
  ]) {
    const { stdout } = git(repoRoot, args);
    for (const line of stdout.split("\n")) {
      const file = line.trim().replace(/\\/g, "/");
      if (file) names.add(file);
    }
  }
  return [...names].sort();
}

function untrackedLines(repoRoot, files) {
  let lines = 0;
  for (const file of files) {
    try {
      lines += readFileSync(path.join(repoRoot, file), "utf8").split("\n").length - 1;
    } catch {
      // 目录 / 二进制 / 已删除：不计
    }
  }
  return lines;
}

function main() {
  const flags = new Set(process.argv.slice(2));
  const repoRoot = process.cwd();
  const scope = loadScope({ repoRoot });

  if (!scope) {
    console.log("check-diff-scope: 未声明范围（AGENT_SCOPE 或 .pi/agent-scope.json），跳过");
    return flags.has("--require") ? 1 : 0;
  }

  const files = changedFiles(repoRoot);
  const { allowed, violations } = classify(files, scope);
  const numstat = git(repoRoot, ["diff", "--numstat", "HEAD"]).stdout;
  const untracked = git(repoRoot, ["ls-files", "--others", "--exclude-standard"]).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const lines = sumNumstat(numstat) + untrackedLines(repoRoot, untracked);

  console.log(`check-diff-scope: ${scope.owner} · ${allowed.length} 个文件在范围内 · ${lines} 行改动`);
  console.log(`  范围：${scope.paths.join(", ")}`);

  let failed = false;
  for (const violation of violations) {
    failed = true;
    console.log(`  ✗ ${violation.file}  (${violation.reason}：${violation.detail})`);
  }

  if (lines > scope.maxLines) {
    console.log(`  ! 改动 ${lines} 行 > 预算 ${scope.maxLines} 行：先拆任务再提交`);
  }
  if (lines > HARD_MAX_LINES) {
    failed = true;
    console.log(`  ✗ 改动 ${lines} 行 > 硬上限 ${HARD_MAX_LINES} 行：这已经不是一次可 review 的提交`);
  }

  if (!failed) console.log("  ✓ 全部在声明范围内");
  return failed ? 1 : 0;
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) process.exit(main());
