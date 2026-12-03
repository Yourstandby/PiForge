#!/usr/bin/env node
/**
 * rpi 底座的端到端冒烟：Host → 解析二进制 → 起 rpi 子进程 → 收 ready → 发 prompt。
 *
 * 为什么要这个脚本：单测只能证明"候选路径算对了"，证明不了"桌面里点一下能发出去"。
 * 之前真实病灶就在这条链上 —— `npm run dev:electron` 下 resources 目录里没有 rpi，
 * 设置页判「未安装」；而哪怕进程起来了，只要 prompt 没被受理，前端就会在 15s 后
 * 报 `agent.command timed out after 15000ms` / 「未送达」。
 *
 * 覆盖：
 *   1. **不设** PI_RPI_BINARY：靠开发态 build/ 扫描找到 rpi（就是被修的路径）；
 *   2. rpi.create 在超时内返回（进程 spawn + ready 都算在里面）；
 *   3. rpi.send 在 15s 内返回 ok —— 这正是"未送达"的那条边界；
 *   4. rpi.events 能读到事件（user 消息回显 / agent_start 之类）；
 *   5. rpi.close + host.shutdown 干净退出。
 *
 * 用法：node scripts/smoke-rpi-session.mjs            # 需要在仓库根跑，且已 build 过 agent-host
 *      node scripts/smoke-rpi-session.mjs --keep     # 失败时留下本次临时目录
 */
import { spawnNodeHost } from "./lib/host-spawn.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostEntry = process.env.PIFORGE_HOST_ENTRY
  ? path.resolve(process.env.PIFORGE_HOST_ENTRY)
  : path.join(repoRoot, "agent-host", "dist", "agent-host", "index.js");
const keep = process.argv.includes("--keep");
/** 模拟打包后的布局：只认 resources/，顺带走 rust-bridge 边件那条传输。 */
const packaged = process.argv.includes("--packaged");

/** create + ready 的容忍度：冷启动含进程 spawn 与扩展发现。 */
const CREATE_TIMEOUT_MS = 40_000;
/** send 的边界对齐前端的 agent.command 默认超时，超了就是用户看到的那条报错。 */
const SEND_TIMEOUT_MS = 15_000;
const FRAME_TIMEOUT_MS = 30_000;

const exe = process.platform === "win32" ? ".exe" : "";
const rpiBinary = path.join(repoRoot, "build", "rpi", `rpi${exe}`);

if (!existsSync(hostEntry)) {
  console.error(`smoke-rpi: 缺少 ${hostEntry}（先跑 npm run build:agent-host）`);
  process.exit(1);
}
const resourcesDir = path.join(repoRoot, "release", "win-unpacked", "resources");
/** 打包布局下 rpi 在 resources/rpi/ 里；开发布局下在 build/rpi/。 */
const packagedRpi = path.join(
  resourcesDir,
  "rpi",
  `rpi${process.platform === "win32" ? ".exe" : ""}`,
);
const expectedBinary = packaged ? packagedRpi : rpiBinary;
if (!existsSync(expectedBinary)) {
  console.error(
    packaged
      ? `smoke-rpi: 缺少 ${packagedRpi}（先跑 npm run pack）`
      : `smoke-rpi: 缺少 ${rpiBinary}（先跑 npm run build:rpi）`,
  );
  process.exit(1);
}

function createEndpoint() {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\piforge-rpi-smoke-${randomBytes(8).toString("hex")}`;
  }
  const dir = path.join(tmpdir(), `piforge-rpi-smoke-${process.pid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, "agent-host.sock");
}

function waitForReady(child) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let output = "";
    const timer = setTimeout(() => finish(new Error("host 没有在超时内报 ready")), FRAME_TIMEOUT_MS);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (output.includes("[agent-host] ready")) finish(null);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.once("exit", (code) => finish(new Error(`host 在 ready 之前退出（code ${code}）\n${output}`)));
    child.once("error", (error) => finish(error));
  });
}

function createClient(endpoint) {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    let buffer = "";
    const pending = [];
    const waiters = [];
    const deliver = (frame) => {
      if (frame.kind === "ping") {
        socket.write(`${JSON.stringify({ kind: "pong", nonce: frame.nonce })}\n`);
        return;
      }
      const waiter = waiters.shift();
      if (waiter) waiter(frame);
      else pending.push(frame);
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) deliver(JSON.parse(line));
      }
    });
    socket.once("connect", () => {
      const next = () => {
        if (pending.length > 0) return Promise.resolve(pending.shift());
        return new Promise((resolveNext, rejectNext) => {
          const timer = setTimeout(() => rejectNext(new Error("等帧超时")), FRAME_TIMEOUT_MS);
          waiters.push((frame) => {
            clearTimeout(timer);
            resolveNext(frame);
          });
        });
      };
      resolve({ socket, send: (frame) => socket.write(`${JSON.stringify(frame)}\n`), next,
        waitFor: async (predicate) => {
          for (;;) {
            const frame = await next();
            if (predicate(frame)) return frame;
          }
        } });
    });
    socket.once("error", reject);
  });
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error(`${label} 超过 ${ms}ms`)), ms)),
  ]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const endpoint = createEndpoint();
  const token = randomBytes(32).toString("hex");
  // 故意不设 PI_RPI_BINARY：走的就是"dev 下自动找到 build/rpi"这条被修的路径。
  const env = {
    PIFORGE_AGENT_ENDPOINT: endpoint,
    PIFORGE_AGENT_TOKEN: token,
  };
  delete process.env.PI_RPI_BINARY;
  delete process.env.RPI_BINARY_PATH;
  if (packaged) env.PIFORGE_RESOURCES_PATH = resourcesDir;
  // 打包布局的 cwd 是安装目录（没有 build/ 可扫），开发布局是仓库根。
  const hostCwd = packaged ? path.join(repoRoot, "release", "win-unpacked") : repoRoot;

  const child = spawnNodeHost({ entry: hostEntry, cwd: hostCwd, stdio: ["ignore", "pipe", "pipe"], env });
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    log += chunk.toString("utf8");
  });

  try {
    await waitForReady(child);
    const client = await createClient(endpoint);
    client.send({ kind: "hello", protocolVersion: 1, token, client: { pid: process.pid, role: "cli" } });
    const hello = await client.waitFor((frame) => frame.kind === "hello_ok" || frame.kind === "hello_error");
    assert.equal(hello.kind, "hello_ok", "hello 失败");

    let nextId = 1;
    const call = async (method, params = {}, timeoutMs = CREATE_TIMEOUT_MS) => {
      const id = nextId++;
      const reply = withTimeout(
        client.waitFor((frame) => frame.kind === "res" && frame.id === id),
        timeoutMs,
        method,
      );
      client.send({ kind: "req", id, method, params });
      const frame = await reply;
      if (frame.ok === false) {
        throw new Error(`${method} 失败：${JSON.stringify(frame.error ?? frame.message ?? frame)}`);
      }
      return frame.result ?? frame.data ?? frame;
    };

    const started = Date.now();
    const created = await call("rpi.create", { cwd: hostCwd });
    const createMs = Date.now() - started;
    const sessionId = created?.session?.sessionId ?? created?.sessionId ?? null;
    assert.ok(typeof sessionId === "string" && sessionId.length > 0, "rpi.create 没返回 sessionId");
    console.log(
      `✔ rpi.create ${createMs}ms（${packaged ? "打包布局：resources/ + 边件" : "未设 PI_RPI_BINARY，靠开发态扫描"}）sessionId=${sessionId}`,
    );

    const sendStart = Date.now();
    await call("rpi.send", { sessionId, text: "回复 ok" }, SEND_TIMEOUT_MS);
    console.log(`✔ rpi.send ${Date.now() - sendStart}ms 返回受理`);

    let events = [];
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const page = await call("rpi.events", { sessionId, afterSeq: 0 });
      events = page?.events ?? [];
      if (events.length > 0) break;
      await sleep(200);
    }
    assert.ok(events.length > 0, "没有收到任何 rpi 事件");
    console.log(`✔ rpi.events 收到 ${events.length} 条事件，首条 type=${events[0]?.event?.type ?? "?"}`);

    await call("rpi.close", { sessionId });
    await call("host.shutdown", {}, 5_000).catch(() => {});
    await sleep(300);
    console.log("✔ rpi.close + host.shutdown 完成");
  } catch (error) {
    const tail = log.split("\n").slice(-25).join("\n");
    console.error("✖ smoke-rpi 失败：", error instanceof Error ? error.message : error);
    if (tail.trim()) console.error(`--- host 输出尾部 ---\n${tail}`);
    process.exitCode = 1;
  } finally {
    child.kill();
    // Windows 的端点是个命名管道（\\.\pipe\…），dirname 不是可删的临时目录。
    if (!keep && process.platform !== "win32") rmSync(path.dirname(endpoint), { recursive: true, force: true });
  }
}

await main();
