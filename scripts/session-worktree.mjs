#!/usr/bin/env node
/**
 * 一会话一工作树：把「同一个 checkout 里多个 pi 会话互相污染」换成物理隔离。
 *
 * 为什么不用声明制硬扛：闸门的输入是整棵工作树的改动，声明只能事后归因，不能改变
 * 输入。只有每棵树只有自己的改动时，verify --precommit / dev server / out-目录
 * 才天然不打架（见 docs/parallel-agents.md 第 6 节）。
 *
 * 做法沿用 scripts/ab-context-eval.mjs 已经验证过的两条：
 *   git worktree add  +  软链 node_modules（不复制 200MB）。
 *
 * 用法：
 *   node scripts/session-worktree.mjs create <seat> [--base <ref>] [--dir <path>]
 *   node scripts/session-worktree.mjs list
 *   node scripts/session-worktree.mjs remove <seat> [--force]
 *
 * 约定：seat 只能是字母数字与 -_（最长 32），目录默认 <主仓名>-<seat> 与主仓同级，
 * 分支默认 work/<seat>。seat 会同时作为 PIFORGE_BUILD_TAG，产物目录因此互不覆盖。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SEAT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export function parseSeat(value) {
  const seat = String(value ?? "").trim();
  if (!SEAT_PATTERN.test(seat)) {
    throw new Error("seat 非法（字母数字与 -_，最长 32）：" + JSON.stringify(value));
  }
  return seat;
}

export function branchForSeat(seat) {
  return "work/" + parseSeat(seat);
}

/** 默认目录与主仓同级：../PiForge-ui。不放在主仓里面 —— 否则它自己会出现在 status 里。 */
export function worktreeDir(repoRoot, seat) {
  const name = path.basename(path.resolve(repoRoot));
  return path.join(path.dirname(path.resolve(repoRoot)), name + "-" + parseSeat(seat));
}

export function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
  };
}

/**
 * 从任意位置的仓库（主仓或某个 worktree）找回主仓根。
 *
 * 用 --git-common-dir 而不是 --show-toplevel：后者在 worktree 里会返回 worktree 自己，
 * 于是「在 worker 里跑 remove」会去删错误的路径。
 */
export function repoRootOf(cwd) {
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.ok && common.stdout) {
    const dir = common.stdout;
    return path.basename(dir) === ".git" ? path.dirname(dir) : dir;
  }
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  return top.ok ? top.stdout : "";
}

/** 解析 git worktree list --porcelain：块之间空行，字段为 "键 值"。 */
export function parseWorktreeList(porcelain) {
  const rows = [];
  let current = null;
  for (const line of String(porcelain ?? "").split(/\r?\n/)) {
    if (!line.trim()) { if (current) rows.push(current); current = null; continue; }
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (key === "worktree") { if (current) rows.push(current); current = { path: value, head: "", branch: "", detached: false, bare: false }; continue; }
    if (!current) continue;
    if (key === "HEAD") current.head = value;
    else if (key === "branch") current.branch = value.replace(/^refs\/heads\//, "");
    else if (key === "detached") current.detached = true;
    else if (key === "bare") current.bare = true;
  }
  if (current) rows.push(current);
  return rows;
}

/** 删树的三条判据：脏、没合并、force。force 也要求显式写出来，不做隐式强删。 */
export function decideRemove({ dirty, force, branchMerged, seat }) {
  if (dirty && !force) return { ok: false, reason: "工作树不干净（" + seat + "），先提交或确认丢弃；确要丢弃加 --force" };
  if (!dirty && branchMerged === false && !force) return { ok: false, reason: "分支还没合并回主干（" + seat + "）；确要丢弃加 --force" };
  return { ok: true, reason: dirty ? "已按 --force 丢弃未提交改动" : "干净" };
}

/**
 * 拆掉 node_modules 链接而不碰目标。
 *
 * Windows 的 junction 在 Node 里是 symbolic link，但 fs.rmSync(recursive) 会把它当目录
 * 递归进去 —— 那删的是主仓的 node_modules。这里必须用 rmdirSync 删链接本身。
 */
export function detachNodeModules(dir) {
  const link = path.join(dir, "node_modules");
  if (!existsSync(link)) return false;
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
    if (process.platform === "win32") rmdirSync(link);
    else unlinkSync(link);
    return true;
  } catch {
    return false;
  }
}

/** 强制收掉残留目录（先摘链接），返回「是否真的没了」。绝不谎报成功。 */
export function forceRemoveDir(dir) {
  detachNodeModules(dir);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
  } catch {
    /* 落空就交给下面的返回值判断 */
  }
  return !existsSync(dir);
}

/** 回收判据：git 说删了不算，磁盘上真没了才算。 */
export function cleanupVerdict({ removed, stillExists }) {
  if (!stillExists) return { ok: true, reason: removed ? "已移除" : "目录已消失（git 元数据由 prune 收尾）" };
  return { ok: false, reason: "git 报成功但目录还在：多半是 node_modules junction 拦住了删除" };
}

function linkNodeModules(dir, repoRoot) {
  const modules = path.join(repoRoot, "node_modules");
  const link = path.join(dir, "node_modules");
  if (!existsSync(modules) || existsSync(link)) return false;
  try {
    if (process.platform === "win32") execFileSync("cmd", ["/c", "mklink", "/J", link, modules], { stdio: "ignore" });
    else execFileSync("ln", ["-s", modules, link], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function dirtyOf(dir) {
  const status = git(dir, ["status", "--porcelain", "-uall"]);
  return status.ok ? status.stdout.split("\n").filter(Boolean).length : -1;
}

function commitCount(dir, base) {
  const count = git(dir, ["rev-list", "--count", base + "..HEAD"]);
  return count.ok ? Number(count.stdout) || 0 : null;
}

function create(repoRoot, seat, options) {
  const dir = options.dir ? path.resolve(options.dir) : worktreeDir(repoRoot, seat);
  const branch = branchForSeat(seat);
  if (existsSync(dir)) throw new Error("目录已存在：" + dir + "（要重建先 remove）");
  if (git(repoRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]).ok) {
    throw new Error("分支已存在：" + branch + "（换个 seat，或先 git branch -D）");
  }
  const base = options.base || "HEAD";
  const added = git(repoRoot, ["worktree", "add", "-b", branch, dir, base]);
  if (!added.ok) throw new Error("git worktree add 失败：" + (added.stderr || added.stdout));
  const linked = linkNodeModules(dir, repoRoot);
  console.log("✓ 工作树已建：" + dir);
  console.log("  分支      " + branch + "  （基于 " + base + "）");
  console.log("  seat      " + seat + "  →  PIFORGE_BUILD_TAG=" + seat + "，产物落在 out-" + seat + "/ .next-" + seat + "/");
  console.log("  node_modules  " + (linked ? "已软链" : "未软链（依赖不全，先跑 npm ci）"));
  console.log("");
  console.log("进入后第一件事（三行，别省）：");
  console.log("  cd " + dir);
  console.log("  export PIFORGE_BUILD_TAG=" + seat);
  console.log("  export AGENT_SCOPE=\"<你这轮要改的路径>\"      # 不声明 = 越界检查放行，等于没开");
  console.log("提交时只 add 自己写的文件；收口走 git switch 主分支 && git merge " + branch);
  return dir;
}

function list(repoRoot) {
  const parsed = parseWorktreeList(git(repoRoot, ["worktree", "list", "--porcelain"]).stdout);
  if (!parsed.length) { console.log("没有工作树。"); return; }
  for (const row of parsed) {
    const main = path.resolve(row.path) === path.resolve(repoRoot);
    const dirty = dirtyOf(row.path);
    const ahead = main ? null : commitCount(row.path, "HEAD");
    const flags = [main ? "主仓" : "", row.branch || (row.detached ? "(detached)" : ""), dirty < 0 ? "状态未知" : dirty === 0 ? "干净" : dirty + " 个未提交"];
    if (ahead) flags.push(ahead + " 个提交领先");
    console.log(row.path.padEnd(40) + " " + flags.filter(Boolean).join(" · "));
  }
}

function remove(repoRoot, seat, options) {
  const dir = options.dir ? path.resolve(options.dir) : worktreeDir(repoRoot, seat);
  const branch = branchForSeat(seat);
  if (!existsSync(dir)) throw new Error("找不到工作树：" + dir);
  const dirty = dirtyOf(dir) > 0;
  const merged = git(repoRoot, ["merge-base", "--is-ancestor", branch, "HEAD"]).ok;
  const verdict = decideRemove({ dirty, force: Boolean(options.force), branchMerged: merged, seat });
  if (!verdict.ok) throw new Error(verdict.reason);
  const removed = git(repoRoot, ["worktree", "remove", "--force", dir]);
  if (!removed.ok && !existsSync(dir)) {
    throw new Error("git worktree remove 失败：" + (removed.stderr || removed.stdout));
  }
  /* 残留就强收：junction 会让 git 删不掉整棵目录，而「报成功」比失败更坏。 */
  if (!forceRemoveDir(dir)) throw new Error("目录删不掉（可能是 node_modules 链接被占用）：" + dir);
  git(repoRoot, ["worktree", "prune"]);
  if (git(repoRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]).ok) {
    git(repoRoot, ["branch", merged ? "-d" : "-D", branch]);
  }
  console.log("✓ 已移除：" + dir + "（" + verdict.reason + "，分支 " + branch + "）");
}

function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((item) => item.startsWith("--")));
  const positional = argv.filter((item) => !item.startsWith("--"));
  const command = positional[0] || "list";
  const seatArg = positional[1];
  const valueOf = (name) => {
    const at = argv.indexOf("--" + name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const repoRoot = repoRootOf(process.cwd());
  if (!repoRoot) { console.error("不在 git 仓库里"); return 1; }
  try {
    if (command === "list") { list(repoRoot); return 0; }
    if (command === "create") { create(repoRoot, parseSeat(seatArg), { base: valueOf("base"), dir: valueOf("dir") }); return 0; }
    if (command === "remove") { remove(repoRoot, parseSeat(seatArg), { force: flags.has("--force"), dir: valueOf("dir") }); return 0; }
    console.error("未知命令：" + command + "（create | list | remove）");
    return 1;
  } catch (error) {
    console.error("✗ " + error.message);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
