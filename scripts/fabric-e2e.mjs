#!/usr/bin/env node
/**
 * Fabric 双实例端到端验收：两套 agentDir、两台「机器」（同一 OS 进程组的两个 daemon），
 * 走完 配对 -> 授权 -> 派活 -> 对端在 worktree 里跑 --exec -> 取回 patch 的全链路。
 *
 * 为什么不用单测代替：fabric 的单测都是注入内存链路的，证明不了「真的能跨进程派活」。
 * 这条脚本是包对外唯一的承诺，也是阶段 b「agent-host/fabric 删除」的验收判据之一。
 *
 * 用法：node scripts/fabric-e2e.mjs [--keep]（--keep 保留临时目录便于排查）
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const root = mkdtempSync(path.join(tmpdir(), "piforge-fabric-e2e-"));
const daemons = [];

function log(message) {
  process.stdout.write(`[fabric-e2e] ${message}\n`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout ?? "";
}

function cli(agentDir, args) {
  const out = run(process.execPath, ["agent-host/fabric/daemon.ts", ...args, "--agent-dir", agentDir]);
  const start = out.indexOf("{");
  if (start < 0) throw new Error(`CLI 没有输出 JSON: ${args.join(" ")} -> ${out}`);
  return JSON.parse(out.slice(start));
}

function startDaemon(name, agentDir, args) {
  const child = spawn(process.execPath, ["agent-host/fabric/daemon.ts", "up", "--name", name, "--agent-dir", agentDir, ...args], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemons.push(child);
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`${name} 启动超时: ${buffer.slice(-400)}`)), 30_000);
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const line = buffer.split("\n").find((item) => item.includes('"nodeId"'));
      if (!line) return;
      clearTimeout(timer);
      resolve({ ...JSON.parse(line.trim()), child });
    });
    child.stderr.on("data", (chunk) => {
      buffer += String(chunk);
    });
  });
}

async function main() {
  const repo = path.join(root, "demo-repo");
  mkdirSync(repo, { recursive: true });
  run("git", ["init", "-q"], { cwd: repo });
  writeFileSync(path.join(repo, "README.md"), "line1\n", "utf8");
  run("git", ["add", "-A"], { cwd: repo });
  run("git", ["-c", "user.email=e2e@local", "-c", "user.name=e2e", "commit", "-qm", "init"], { cwd: repo });

  const agent = path.join(root, "fake-agent.mjs");
  writeFileSync(agent, 'import { appendFileSync } from "node:fs";\nappendFileSync("changed.txt", `agent ran: ${process.argv.slice(2).join(" ")}\n`);\nconsole.log("done: wrote changed.txt");\n', "utf8");

  const dirA = path.join(root, "agent-a");
  const dirB = path.join(root, "agent-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  log("启动两个 daemon（同机不同 agentDir，模拟两台机器）");
  const a = await startDaemon("E2E-A", dirA, ["--repo", repo, "--exec", "echo unused"]);
  const b = await startDaemon("E2E-B", dirB, ["--repo", repo, "--exec", `"${process.execPath}" "${agent}" {prompt}`]);
  log(`A=${a.nodeId}:${a.port}  B=${b.nodeId}:${b.port}`);

  log("A 向 B 发起配对");
  const pair = cli(dirA, ["pair", "--address", "127.0.0.1", "--port", String(b.port)]);
  if (!pair.ok || !/^\d{6}$/.test(String(pair.sas))) throw new Error(`配对没拿到 SAS: ${JSON.stringify(pair)}`);

  log("B 允许 A（授予 workspace-rw+bash）");
  const allowed = cli(dirB, ["allow", a.nodeId, "--grants", "workspace-rw+bash"]);
  if (!allowed.ok) throw new Error(`allow 失败: ${JSON.stringify(allowed)}`);

  log("A 派活给 B");
  const dispatched = cli(dirA, ["dispatch", "--to", b.nodeId, "--prompt", "写一行到 changed.txt"]);
  if (!dispatched.ok) throw new Error(`派活失败: ${JSON.stringify(dispatched)}`);
  const taskId = dispatched.taskId;

  log(`等 B 跑完（taskId=${taskId}）`);
  let state = "";
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const status = cli(dirA, ["status", taskId]);
    state = status?.task?.state ?? "";
    if (state === "done") break;
    if (state === "failed" || state === "lost") throw new Error(`任务失败: ${JSON.stringify(status?.task)}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  if (state !== "done") throw new Error(`任务超时未完成（最后状态 ${state || "unknown"}）`);

  log("取回 patch");
  const diff = cli(dirA, ["diff", taskId]);
  if (!diff || typeof diff.text !== "string" || !diff.text.includes("changed.txt")) {
    throw new Error(`patch 没回来: ${JSON.stringify(diff)}`);
  }

  log("审计与急停");
  const audit = cli(dirB, ["audit", "--tail", "1"]);
  if (!Array.isArray(audit.entries) || audit.entries.length === 0) throw new Error("B 侧没有审计记录");
  const panic = cli(dirB, ["panic"]);
  if (panic.revoked !== 1) throw new Error(`急停没有撤销档位: ${JSON.stringify(panic)}`);

  log(`PASS  状态=${state}  patch=${diff.bytes}B  审计=${audit.total} 条`);
}

main()
  .catch((error) => {
    process.stderr.write(`[fabric-e2e] FAIL  ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const child of daemons) child.kill();
    if (keep) process.stdout.write(`[fabric-e2e] 临时目录保留在 ${root}\n`);
    else rmSync(root, { recursive: true, force: true });
  });
