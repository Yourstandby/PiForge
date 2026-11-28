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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ensureHeapFloor, heapMbFromEnv, nodeChildEnv } from "./lib/node-env.mjs";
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
const PROFILE_FLAGS = ["changed", "fast", "full", "precommit", "ci", "prod"];

function parseFlags(argv) {
  const flags = new Set();
  for (const arg of argv) {
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    flags.add(arg.slice(2));
  }
  return flags;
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
    console.log(`- ${step.id.padEnd(18)} skipped  (${command.skip})`);
    return { id: step.id, ok: true, skipped: true, ms: 0 };
  }

  const started = Date.now();
  const transcript = [];
  for (const args of command.argv) {
    const child = command.file === ctx.node
      ? spawnSync(ctx.node, args, { cwd: repoRoot, env: ctx.env, encoding: "utf8", timeout: ctx.timeoutMs, maxBuffer: 64 * 1024 * 1024 })
      : spawnSync(command.file, args, { cwd: repoRoot, env: ctx.env, encoding: "utf8", timeout: ctx.timeoutMs, maxBuffer: 64 * 1024 * 1024, shell: true });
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
  const seconds = (ms / 1000).toFixed(1);
  if (ok) {
    console.log(`✓ ${step.id.padEnd(18)} ${seconds}s`);
    return { id: step.id, ok: true, ms, logPath };
  }
  console.log(`✗ ${step.id.padEnd(18)} ${seconds}s   ← exit ${status}`);
  console.log(tail(text).replace(/^/gm, "    "));
  console.log(`    完整日志：${path.relative(repoRoot, logPath)}`);
  return { id: step.id, ok: false, ms, logPath, status };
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
    env: nodeChildEnv({ ...process.env, PIFORGE_VERIFY: "1" }, { heapMb }),
    heapMb,
    timeoutMs: Number(process.env.PIFORGE_VERIFY_TIMEOUT_MS ?? 15 * 60 * 1000),
  };

  console.log(
    `verify: ${profileName} · ${changed.length} 个改动文件` +
      (groups.length > 0 ? ` · 涉及 ${groups.join(", ")}` : "") +
      (withAgentHost ? "" : " · 无 agent-host"),
  );

  const results = [];
  for (const step of steps) {
    if (!shouldRunStep(step, groups)) {
      console.log(`- ${step.id.padEnd(18)} skipped  (改动不涉及 ${step.groups.join("/")})`);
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
  console.log(`verify: 堆上限 ${floor.limitMb}MB 不足，已用 ${floor.floorMb}MB 重开（PIFORGE_HEAP_MB 可覆盖）`);
  process.exit(floor.status ?? 1);
}

try {
  process.exit(main());
} catch (error) {
  console.error(`verify: ${error.message}`);
  process.exit(1);
}
