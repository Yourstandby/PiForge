#!/usr/bin/env node
/**
 * 合流：把 worker 分支按契约的依赖拓扑序合进 integration/<taskId>。
 *
 * 铁律：
 *   - 只往 integration 分支合，绝不直接碰主干。
 *   - 冲突 = 路径所有权声明与实际改动不符 = 规划错误；abort 后标 needs-replan，
 *     不在这里解冲突（解冲突会顺带破坏所有权记录，并把规划失误掩盖成技术问题）。
 *   - 工作区必须干净才动手，否则拒绝。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CONTRACT_JSON, parseContract, planMergeOrder } from "./task-contract.mjs";

export function git(repoRoot, args) {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
  };
}

export function isGitRepo(repoRoot) {
  return git(repoRoot, ["rev-parse", "--git-dir"]).ok;
}

export function currentBranch(repoRoot) {
  const result = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return result.ok ? result.stdout : "";
}

/** 契约目录是流程输入，不算脏：它可能刚被 task-contract.mjs --write-md 生成还没提交。 */
export const CONTRACT_DIR_PREFIX = ".pi/tasks/";

export function isClean(repoRoot) {
  // -uall：不让未跟踪目录折叠成 "?? .pi/"，否则没法按前缀放行。
  const raw = git(repoRoot, ["status", "--porcelain", "-uall"]).stdout;
  if (!raw) return true;
  return raw
    .split("\n")
    .filter(Boolean)
    .every((line) => {
      const file = line.slice(3).trim().replace(/\\/g, "/");
      return file === ".pi/tasks" || file.startsWith(CONTRACT_DIR_PREFIX);
    });
}

export function branchExists(repoRoot, branch) {
  if (!branch) return false;
  return git(repoRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]).ok;
}

export function sliceBranch(contract, slice) {
  return slice.branchName || "worker/" + contract.taskId + "/" + slice.id;
}

export function mergeIntoIntegration(options) {
  const repoRoot = options.repoRoot;
  const contract = options.contract;
  const branch = options.branch || contract.integrationBranch;
  const dryRun = Boolean(options.dryRun);
  const result = { ok: true, branch, dryRun, merged: [], conflicted: [], missing: [], status: "merged", error: "" };

  if (!isGitRepo(repoRoot)) return { ...result, ok: false, status: "not-a-repo", error: "不是 git 仓库：" + repoRoot };
  // dry-run 也检查：预演放过、真跑拒绝会误导。
  if (!isClean(repoRoot)) {
    return { ...result, ok: false, status: "dirty", error: "工作区不干净：先提交或 stash，合流必须从干净状态开始" };
  }

  if (!dryRun) {
    const switched = branchExists(repoRoot, branch) ? git(repoRoot, ["switch", branch]) : git(repoRoot, ["switch", "-c", branch]);
    if (!switched.ok) return { ...result, ok: false, status: "switch-failed", error: switched.stderr };
  }

  const order = planMergeOrder(contract.slices);
  for (const slice of order) {
    const source = sliceBranch(contract, slice);
    if (!branchExists(repoRoot, source)) {
      result.missing.push({ id: slice.id, branch: source });
      continue;
    }
    if (dryRun) {
      result.merged.push({ id: slice.id, branch: source });
      continue;
    }
    const merged = git(repoRoot, ["merge", "--no-ff", "--no-edit", "-m", "merge " + source, source]);
    if (merged.ok) {
      result.merged.push({ id: slice.id, branch: source });
      continue;
    }
    const files = git(repoRoot, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);
    git(repoRoot, ["merge", "--abort"]);
    result.conflicted.push({ id: slice.id, branch: source, files });
    result.ok = false;
    result.status = "needs-replan";
    break;
  }

  if (result.ok && result.missing.length > 0) {
    result.ok = false;
    result.status = "incomplete";
  }
  return result;
}

function printReport(result) {
  if (result.error) console.log("✗ " + result.error);
  console.log("task-merge: " + (result.dryRun ? "[演练] " : "") + "integration 分支 " + result.branch + " · " + result.status);
  for (const item of result.merged) console.log("  ✓ 已合 " + item.id + "  (" + item.branch + ")");
  for (const item of result.conflicted) {
    console.log("  ✗ 冲突 " + item.id + "  (" + item.branch + ")：" + (item.files.join(", ") || "未知文件"));
    console.log("    → 已 abort。冲突说明路径所有权声明与实际改动不符，这是切分错误：");
    console.log("      把该切片标 needs-replan 重新切分，不要在这里解冲突。");
  }
  for (const item of result.missing) console.log("  ! 缺分支 " + item.id + "  (" + item.branch + ")：该 worker 没有产出，按失败计");
  if (result.status === "needs-replan" || result.status === "incomplete") {
    console.log("  → 熔断：停在 integration 分支上，别回滚（已投入的成果留着让人接手）");
  }
}

function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((item) => item.startsWith("--")));
  const positional = argv.filter((item) => !item.startsWith("--"));
  const contractPath = positional[0] || path.join(".pi", "tasks", CONTRACT_JSON);
  if (!existsSync(contractPath)) {
    console.log("task-merge: 找不到契约 " + contractPath);
    return 1;
  }
  const contract = parseContract(readFileSync(contractPath, "utf8"), contractPath);
  const result = mergeIntoIntegration({ repoRoot: process.cwd(), contract, dryRun: flags.has("--dry-run") });
  if (flags.has("--json")) console.log(JSON.stringify(result, null, 2));
  else printReport(result);
  return result.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) process.exit(main());
