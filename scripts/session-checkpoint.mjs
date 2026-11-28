#!/usr/bin/env node
/**
 * 会话检查点：把「工作区当前状态 + 会话文件引用」固定成一个可复用的 git ref。
 *
 * 为什么需要：PiForge 的多会话天生需要「在这里分叉，试三种方案」——现在只有 git worktree
 * （文件层），缺一个把未提交改动一起固定下来的原语。这里补上：checkpoint 之后可以从同一点
 * 派生任意多个 branch（worktree），失败直接丢，不影响主工作区。
 *
 * 关键安全点：**不碰用户的 index 与工作区**。用临时 GIT_INDEX_FILE 造 commit-tree，
 * 只用 update-ref 挂一个 refs/piforge/checkpoints/<id>。create 之后 `git status` 一字不变。
 *
 * 用法：
 *   node scripts/session-checkpoint.mjs create [--label x] [--session <file>]
 *   node scripts/session-checkpoint.mjs list
 *   node scripts/session-checkpoint.mjs show --id <id>
 *   node scripts/session-checkpoint.mjs branch --id <id> --name <n> [--count 2]
 *   node scripts/session-checkpoint.mjs restore --id <id> [--apply --yes]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256 } from "../lib/session-bundle.ts";

// 默认作用于**当前目录**：PiForge 是桌面 App，checkpoint 的对象是用户的工作区。
// 只有模块化调用（测试）才显式传 cwd。
const repoRoot = process.cwd();
export const scriptDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STORE = ".piforge/checkpoints";
export const REF_PREFIX = "refs/piforge/checkpoints/";

/**
 * 从 git 钩子里跑时，git 会给子进程设 GIT_DIR / GIT_INDEX_FILE 等变量，指向**当前仓库**。
 * 我们对一个*别的*仓库（比如临时测试库、用户工作区）执行 git 时必须把它们剥掉，
 * 否则 git 会在错误的仓库里操作，报出
 * `Unable to create <worktree>/.git/index.lock: No such file or directory` 这类怪错。
 */
export function scrubGitEnv(env, { keepIndexFile = false } = {}) {
  const next = { ...env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_NAMESPACE"]) {
    delete next[key];
  }
  if (!keepIndexFile) delete next.GIT_INDEX_FILE;
  return next;
}

function git(args, { cwd = repoRoot, env = scrubGitEnv(process.env), allowFail = false } = {}) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} 失败：${(result.stderr || result.stdout || "").trim()}`);
  }
  return { ok: result.status === 0, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}

function authorEnv(cwd) {
  const name = git(["config", "user.name"], { cwd, allowFail: true }).stdout || "piforge-checkpoint";
  const email = git(["config", "user.email"], { cwd, allowFail: true }).stdout || "checkpoint@piforge.local";
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

export function checkpointStoreDir(cwd = repoRoot) {
  return path.join(cwd, STORE);
}

function manifestPath(cwd, id) {
  return path.join(checkpointStoreDir(cwd), `${id}.json`);
}

export function newCheckpointId(now = Date.now()) {
  return `ck-${now}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 造一个包含「已跟踪改动 + 未跟踪文件」的 commit，挂到 refs/piforge/checkpoints/<id>。
 * 全程用临时 index，不触碰用户 index/工作区。
 */
export function createCheckpoint({
  cwd = repoRoot,
  label = "",
  sessionFile = "",
  id = newCheckpointId(),
  keepIndexFile = false,
} = {}) {
  const hasHead = git(["rev-parse", "--verify", "HEAD"], { cwd, allowFail: true }).ok;
  const head = hasHead ? git(["rev-parse", "HEAD"], { cwd }).stdout : "";
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd, allowFail: true }).stdout;

  const indexDir = mkdtempSync(path.join(tmpdir(), "piforge-ckpt-"));
  const indexFile = path.join(indexDir, "index");
  const env = { ...scrubGitEnv(process.env, { keepIndexFile: true }), ...authorEnv(cwd), GIT_INDEX_FILE: indexFile };
  try {
    git(hasHead ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], { cwd, env });
    git(["add", "-A"], { cwd, env });
    const tree = git(["write-tree"], { cwd, env }).stdout;
    const message = `piforge checkpoint ${id}${label ? ` (${label})` : ""}`;
    const commitArgs = ["commit-tree", tree, "-m", message, ...(hasHead ? ["-p", head] : [])];
    const commit = git(commitArgs, { cwd, env }).stdout;
    git(["update-ref", `${REF_PREFIX}${id}`, commit], { cwd });

    const dirty = git(["status", "--porcelain"], { cwd }).stdout
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);

    const manifest = {
      id,
      label,
      createdAt: new Date().toISOString(),
      ref: `${REF_PREFIX}${id}`,
      commit,
      base: head,
      branch,
      sessionFile: sessionFile ? path.resolve(cwd, sessionFile) : "",
      sessionSha256:
        sessionFile && existsSync(path.resolve(cwd, sessionFile)) ? sha256(readFileSync(path.resolve(cwd, sessionFile))) : "",
      dirtyFiles: dirty,
    };
    mkdirSync(checkpointStoreDir(cwd), { recursive: true });
    writeFileSync(manifestPath(cwd, id), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return manifest;
  } finally {
    if (!keepIndexFile) {
      try {
        unlinkSync(indexFile);
      } catch {
        // 临时 index 清理失败不影响 checkpoint
      }
      rmSync(indexDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

export function listCheckpoints(cwd = repoRoot) {
  const dir = checkpointStoreDir(cwd);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function showCheckpoint(id, cwd = repoRoot) {
  const file = manifestPath(cwd, id);
  if (!existsSync(file)) throw new Error(`没有 checkpoint ${id}（先 create，或 list 看有哪些）`);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const stat = git(["diff", "--stat", manifest.commit, "HEAD"], { cwd, allowFail: true }).stdout;
  return { manifest, stat };
}

/** 从 checkpoint 派生 worktree：每个 name 一个分支 + 独立工作目录，主工作区不受影响。 */
export function createBranches({ id, names, cwd = repoRoot, baseDir } = {}) {
  const manifest = showCheckpoint(id, cwd).manifest;
  const root = baseDir ?? path.join(cwd, "tmp", "checkpoints", id);
  mkdirSync(root, { recursive: true });
  const created = [];
  for (const name of names) {
    const branchName = `piforge/ckpt/${id}/${name}`;
    const worktree = path.join(root, name);
    git(["worktree", "add", "-b", branchName, worktree, manifest.commit], { cwd });
    created.push({ name, branchName, worktree });
  }
  return { manifest, created };
}

function args() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const flags = new Map();
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      flags.set(key, next);
      index += 1;
    } else flags.set(key, true);
  }
  return { command, flags };
}

function main() {
  const { command, flags } = args();
  try {
    if (command === "create") {
      const manifest = createCheckpoint({
        cwd: String(flags.get("cwd") ?? process.cwd()),
        label: String(flags.get("label") ?? ""),
        sessionFile: String(flags.get("session") ?? ""),
      });
      console.log(`✓ checkpoint ${manifest.id} → ${manifest.ref}`);
      console.log(`  commit ${manifest.commit.slice(0, 12)} · ${manifest.dirtyFiles.length} 个未提交文件`);
      return 0;
    }
    if (command === "list") {
      const rows = listCheckpoints(String(flags.get("cwd") ?? process.cwd()));
      if (rows.length === 0) console.log("(还没有 checkpoint)");
      for (const row of rows) {
        console.log(`${row.id}  ${row.createdAt}  ${row.dirtyFiles.length} dirty  ${row.label}`);
      }
      return 0;
    }
    if (command === "show") {
      const { manifest, stat } = showCheckpoint(String(flags.get("id")), String(flags.get("cwd") ?? process.cwd()));
      console.log(JSON.stringify(manifest, null, 2));
      if (stat) console.log(`-- diff 到当前 HEAD --\n${stat}`);
      return 0;
    }
    if (command === "branch") {
      const id = String(flags.get("id"));
      const name = String(flags.get("name"));
      const count = Number(flags.get("count") ?? 1);
      const names =
        count > 1 ? Array.from({ length: count }, (_, index) => `${name}-${index + 1}`) : [name];
      const { created } = createBranches({ id, names, cwd: String(flags.get("cwd") ?? process.cwd()) });
      for (const row of created) console.log(`✓ ${row.branchName} → ${row.worktree}`);
      return 0;
    }
    if (command === "restore") {
      const id = String(flags.get("id"));
      const { manifest } = showCheckpoint(id, String(flags.get("cwd") ?? process.cwd()));
      console.log(`checkpoint ${id} → ${manifest.commit}`);
      console.log("安全做法（推荐）：从它派生一个分支去试");
      console.log(`  node scripts/session-checkpoint.mjs branch --id ${id} --name try-1`);
      if (flags.get("apply") === true && flags.get("yes") === true) {
        git(["checkout", manifest.commit, "--", "."], { cwd: String(flags.get("cwd") ?? process.cwd()) });
        console.log("已把该 checkpoint 的文件内容写回工作区（未提交）");
        return 0;
      }
      console.log("要直接覆盖工作区文件：加 --apply --yes（慎用，不可自动回滚）");
      return 0;
    }
    console.error("用法：create | list | show --id | branch --id --name [--count N] | restore --id [--apply --yes]");
    return 1;
  } catch (error) {
    console.error(`session-checkpoint: ${error.message}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) process.exit(main());
