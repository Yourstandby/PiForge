#!/usr/bin/env node
/**
 * 唯一验证入口。任何会话、任何子 agent 都用这一条命令证明"我没搞坏东西"。
 *
 *   node scripts/verify.mjs                  # 默认 --changed：只跑改动相关
 *   node scripts/verify.mjs --fast           # lint + tsc + SDK 边界
 *   node scripts/verify.mjs --full           # 全量测试 + agent-host 构建 + 冒烟
 *   node scripts/verify.mjs --precommit      # 越界检查 + 快速验证（并行会话用）
 *   node scripts/verify.mjs --ci --json      # CI 用，输出每步耗时
 *   node scripts/verify.mjs --prod           # 出包前：全量 + 静态构建自检
 *
 * 约定：
 *   - 串行执行（内存大户，并行只会互相挤爆）。
 *   - 失败只打尾部 25 行 + 完整日志路径 `tmp/verify/<step>.log`。
 *   - 退出码：0 全绿，1 有失败。
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { HEAP_FLOOR_MARKER, ensureHeapFloor, heapMbFromEnv, nodeChildEnv } from "./lib/node-env.mjs";
import {
  PROFILES,
  dirtyGroups,
  resolveProfile,
  shouldRunStep,
  stepCommand,
} from "./lib/verify-steps.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOG_DIR = path.join(repoRoot, "tmp", "verify");
const TAIL_LINES = 25;
/** 进度行默认走 stdout；`--json` 时整体改走 stderr，保证 stdout 只有 JSON。 */
let progress = (...args) => console.log(...args);
const PROFILE_FLAGS = ["changed", "fast", "full", "precommit", "ci", "ci-full", "prod"];
const TREND_FILE = path.join(repoRoot, "docs", "measurements", "verify-trend.csv");
const KEEP_LOGS = 20;

function parseFlags(argv) {
  const flags = new Set();
  for (const arg of argv) {
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    flags.add(arg.slice(2));
  }
  return flags;
}

/** 仓库里所有 test 文件（走 git 索引，天然排除 node_modules / 构建产物）。 */
function listTests() {
  try {
    return git(["ls-files", "*.test.ts", "*.test.tsx", "*.test.mjs", "*.test.cjs", "*.test.js"])
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 反向引用：哪些 test 文件提到了这个 stem（同目录没有 test 时的第三档）。 */
function grepImporters(stem) {
  if (!stem || stem.length < 3) return [];
  const result = spawnSync("git", ["grep", "-l", "-F", stem, "--", "*.test.ts", "*.test.tsx", "*.test.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) return [];
  return (result.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 40);
}

function git(args) {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || ""}`);
  return result.stdout;
}

/** 已提交(相对 HEAD) + 暂存 + 未跟踪，三段都要，否则本地跑等于瞎跑。 */
function changedFiles() {
  try {
    const names = new Set();
    for (const args of [
      ["diff", "--name-only", "HEAD"],
      ["diff", "--name-only", "--cached"],
      ["ls-files", "--others", "--exclude-standard"],
    ]) {
      for (const line of git(args).split("\n")) {
        const file = line.trim();
        if (file) names.add(file.replace(/\\/g, "/"));
      }
    }
    return [...names].sort();
  } catch (error) {
    console.error(`verify: 读不到 git 变更集（${error.message}），按"全部改动"处理`);
    return ["lib/unknown.ts"];
  }
}

function tail(text, lines = TAIL_LINES) {
  const rows = String(text).trimEnd().split("\n");
  return rows.slice(-lines).join("\n");
}

function runStep(step, ctx) {
  const command = stepCommand(step, ctx);
  if (command.skip) {
    progress(`- ${step.id.padEnd(18)} skipped  (${command.skip})`);
    return { id: step.id, ok: true, skipped: true, ms: 0 };
  }

  const started = Date.now();
  const transcript = [];
  for (const args of command.argv) {
    const common = { cwd: repoRoot, env: ctx.env, timeout: ctx.timeoutMs, maxBuffer: 64 * 1024 * 1024 };
    // --verbose：长步骤（test 54s）不再静默，直接流到终端；日志仍然落盘。
    const child = command.file === ctx.node
      ? spawnSync(ctx.node, args, ctx.verbose ? { ...common, stdio: "inherit" } : { ...common, encoding: "utf8" })
      : spawnSync(command.file, args, ctx.verbose ? { ...common, stdio: "inherit", shell: true } : { ...common, encoding: "utf8", shell: true });
    transcript.push(`$ ${command.file} ${args.join(" ")}`, child.stdout ?? "", child.stderr ?? "");
    if (child.error) transcript.push(String(child.error));
    if (child.status !== 0) {
      return finish({ step, ok: false, ms: Date.now() - started, transcript, status: child.status ?? 1 });
    }
  }
  return finish({ step, ok: true, ms: Date.now() - started, transcript, status: 0 });
}

function finish({ step, ok, ms, transcript, status }) {
  const text = transcript.join("\n");
  mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${step.id}.log`);
  writeFileSync(logPath, text, "utf8");
  pruneLogs();
  const seconds = (ms / 1000).toFixed(1);
  if (ok) {
    progress(`✓ ${step.id.padEnd(18)} ${seconds}s`);
    return { id: step.id, ok: true, ms, logPath };
  }
  progress(`✗ ${step.id.padEnd(18)} ${seconds}s   ← exit ${status}`);
  progress(tail(text).replace(/^/gm, "    "));
  progress(`    完整日志：${path.relative(repoRoot, logPath)}`);
  return { id: step.id, ok: false, ms, logPath, status };
}

/** 只保留最近 KEEP_LOGS 份日志，别让 tmp/verify 无界增长。 */
function pruneLogs() {
  try {
    const files = readdirSync(LOG_DIR).filter((name) => name.endsWith(".log"));
    if (files.length <= KEEP_LOGS) return;
    files.map((name) => ({ name, at: statSync(path.join(LOG_DIR, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(KEEP_LOGS)
      .forEach((row) => unlinkSync(path.join(LOG_DIR, row.name)));
  } catch {
    // 日志清理失败不该影响验证结论
  }
}

/** 耗时趋势：每次运行追加一行，回归时能看出哪一步变慢了。 */
function recordTrend({ profileName, results, totalMs, ok }) {
  try {
    mkdirSync(path.dirname(TREND_FILE), { recursive: true });
    if (!existsSync(TREND_FILE)) writeFileSync(TREND_FILE, "timestamp,profile,ok,total_ms,steps\n", "utf8");
    const steps = results.filter((row) => !row.skipped).map((row) => `${row.id}=${row.ms}`).join("|");
    const row = [new Date().toISOString(), profileName, ok ? 1 : 0, totalMs, steps].join(",");
    appendFileSync(TREND_FILE, `${row}\n`, "utf8");
  } catch {
    // 记录失败不影响验证结论
  }
}

function withoutFloorMarker(env) {
  const next = { ...env };
  delete next[HEAP_FLOOR_MARKER];
  return next;
}

function main() {
  const flags = parseFlags(process.argv.slice(2));

  if (flags.has("help")) {
    console.log("用法: node scripts/verify.mjs [--changed|--fast|--full|--precommit|--ci|--prod] [--json] [--list]");
    console.log("");
    for (const [name, profile] of Object.entries(PROFILES)) {
      console.log(`  --${name.padEnd(10)} ${profile.desc}`);
      console.log(`             ${profile.steps.join(" → ")}`);
    }
    return 0;
  }

  if (flags.has("list")) {
    console.log(JSON.stringify(PROFILES, null, 2));
    return 0;
  }

  const requested = PROFILE_FLAGS.filter((name) => flags.has(name));
  if (requested.length > 1) throw new Error(`一次只能选一个档位：${requested.join(", ")}`);
  const profileName = requested[0] ?? "changed";
  const steps = resolveProfile(profileName);

  const changed = changedFiles();
  const groups = dirtyGroups(changed);
  const withAgentHost = existsSync(path.join(repoRoot, "agent-host", "tsconfig.json"));

  const heapMb = Number(process.env.PIFORGE_VERIFY_HEAP_MB ?? heapMbFromEnv(process.env));
  const ctx = {
    repoRoot,
    node: process.execPath,
    pkg: JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")),
    changed,
    groups,
    // 步骤子进程一律不带防重入标记：`node-env.test.mjs` 这类用例会断言「没有标记时的行为」，
    // 标记泄漏进去会让它们假红（实测踩过一次）。堆已经由 NODE_OPTIONS 给足，不需要重开。
    env: withoutFloorMarker(nodeChildEnv({ ...process.env, PIFORGE_VERIFY: "1" }, { heapMb })),
    heapMb,
    timeoutMs: Number(process.env.PIFORGE_VERIFY_TIMEOUT_MS ?? 15 * 60 * 1000),
    testConcurrency: Number(process.env.PIFORGE_TEST_CONCURRENCY ?? 0),
    verbose: flags.has("verbose"),
    listTests,
    grepImporters,
  };

  // --json 模式下 stdout 必须是纯 JSON，人类可读的头行走 stderr。
  const say = flags.has("json") ? console.error : console.log;
  if (flags.has("json")) progress = (...args) => console.error(...args);
  say(
    `verify: ${profileName} · ${changed.length} 个改动文件` +
      (groups.length > 0 ? ` · 涉及 ${groups.join(", ")}` : "") +
      (withAgentHost ? "" : " · 无 agent-host"),
  );

  // 只有「按改动选步骤」的档位才用 groups 门控；闸门档位（full/ci/ci-full/prod）一律全跑。
  const gateOnGroups = profileName === "changed" || profileName === "precommit";

  const results = [];
  for (const step of steps) {
    if (!shouldRunStep(step, groups, { gate: gateOnGroups })) {
      progress(`- ${step.id.padEnd(18)} skipped  (改动不涉及 ${step.groups.join("/")})`);
      results.push({ id: step.id, ok: true, skipped: true, ms: 0 });
      continue;
    }
    const result = runStep(step, ctx);
    results.push(result);
    if (!result.ok) break;
  }

  const ran = results.filter((row) => !row.skipped);
  const failed = results.filter((row) => !row.ok);
  const totalMs = ran.reduce((sum, row) => sum + row.ms, 0);
  const summary = `${ran.length - failed.length} passed · ${failed.length} failed · ${(totalMs / 1000).toFixed(1)}s`;

/** 只有重档位值得进趋势（--changed/--fast 每天跑几十次，只会把文件刷成噪音）。 */
const RECORD_PROFILES = new Set(["full", "ci", "ci-full", "prod"]);
  if (!flags.has("no-record") && RECORD_PROFILES.has(profileName)) {
    recordTrend({ profileName, results, totalMs, ok: failed.length === 0 });
  }

  if (flags.has("json")) {
    console.log(JSON.stringify({ profile: profileName, ok: failed.length === 0, changed, summary, steps: results }, null, 2));
  } else {
    console.log("─".repeat(52));
    console.log(`${summary}   → node scripts/verify.mjs --${profileName}`);
    if (failed.length > 0) {
      console.log(`下一步：读 tmp/verify/${failed[0].id}.log，或直接 --full 看全量`);
    }
  }
  return failed.length === 0 ? 0 : 1;
}

// 自己也可能被宿主塞进小堆：不够就带大堆重开一次（随后只跑重开后的那一份）。
const floor = ensureHeapFloor();
if (floor.restarted) {
  // 走 stderr：--json / --list 的 stdout 必须是纯 JSON，否则下游解析必炸（实测踩过）。
  console.error(`verify: 堆上限 ${floor.limitMb}MB 不足，已用 ${floor.floorMb}MB 重开（PIFORGE_HEAP_MB 可覆盖）`);
  process.exit(floor.status ?? 1);
}

try {
  process.exit(main());
} catch (error) {
  console.error(`verify: ${error.message}`);
  process.exit(1);
}
