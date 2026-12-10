import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildSessionHealth,
  collectSessionHealth,
  describeHeartbeat,
  describeReadOnly,
  formatAge,
  readCrewStates,
} from "./session-health.ts";

const NOW = Date.parse("2026-12-10T04:00:00Z");

function health(over: Partial<Parameters<typeof buildSessionHealth>[0]> = {}) {
  return buildSessionHealth({
    pid: 100,
    now: NOW,
    lock: { pid: 100, at: NOW - 1000 },
    holderAlive: true,
    issues: [],
    idle: [],
    heartbeatAt: NOW - 12_000,
    guardEnabled: true,
    crew: {},
    ...over,
  });
}

test("锁在自己手里不算只读", () => {
  assert.equal(health().readOnly, false);
});

test("锁在另一个活着的进程手里 = 只读，且横幅说得出是谁、多久前", () => {
  const readOnly = health({ lock: { pid: 12345, at: NOW - 180_000 } });
  assert.equal(readOnly.readOnly, true);
  assert.equal(describeReadOnly(readOnly, NOW), "工作区锁在 pid 12345（3 分钟前）手里");
});

test("别人的死锁可以直接接管：不算只读", () => {
  const stale = health({ lock: { pid: 12345, at: NOW - 3_600_000 }, holderAlive: false });
  assert.equal(stale.readOnly, false);
  assert.equal(describeReadOnly(stale, NOW), "");
});

test("formatAge 只说量级", () => {
  assert.equal(formatAge(12_000), "12 秒前");
  assert.equal(formatAge(180_000), "3 分钟前");
  assert.equal(formatAge(7_200_000), "2 小时前");
  assert.equal(formatAge(null), "时间未知");
});

test("心跳的三种「没有」分开说", () => {
  assert.equal(describeHeartbeat(health({ guardEnabled: false })), "监督心跳：已关闭（PIFORGE_TURNEND_GUARD=0）");
  assert.equal(describeHeartbeat(health({ heartbeatAt: null })), "监督心跳：没有心跳文件（loop 没跑过）");
  assert.equal(describeHeartbeat(health()), "监督心跳：12 秒前");
});

test("paused 到期后不再算「在等」", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-crew-"));
  mkdirSync(join(cwd, ".pi", "crew"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "crew", "coder.status"),
    "paused: 等上游放行 until 2026-12-10T03:00:00Z\n",
    "utf8",
  );
  const crew = readCrewStates(cwd, NOW);
  assert.equal(crew.coder?.state, "unknown");
  assert.equal(crew.coder?.expired, true);
});

test("状态行文件缺失 = 没有状态行，不是「都在闲」", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-crew-none-"));
  assert.deepEqual(readCrewStates(cwd, NOW), {});
});

/* 这一条是那次误报的回归：project.json 与心跳文件都是运行期产物，新工作区必然没有，
   把它们记成「缺源」等于每次开新项目都亮一盏永远关不掉的灯。 */
test("全新工作区不报异常：没开过 loop 只是能力没启用（idle）", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-health-"));
  const collected = collectSessionHealth({ cwd, pid: 100, now: NOW, env: {} });
  assert.deepEqual(collected.issues, []);
  assert.deepEqual(collected.idle, [".pi/project.json", ".pi/supervision/last-beat"]);
  assert.equal(collected.readOnly, false);
  assert.equal(collected.heartbeatAgeMs, null);
});

function workspace(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-health-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(cwd, ...rel.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(cwd, ...rel.split("/")), body, "utf8");
  }
  return cwd;
}

test("写了一半的 project.json 才算异常：它会让自动跑整个项目当场失败", () => {
  const cwd = workspace({ ".pi/project.json": '{ "tasks": [' });
  const collected = collectSessionHealth({ cwd, pid: 100, now: NOW, env: {} });
  assert.deepEqual(collected.issues, [".pi/project.json"]);
  assert.deepEqual(collected.idle, [".pi/supervision/last-beat"]);
});

test("有计划但心跳过期 = 监督停了", () => {
  const cwd = workspace({
    ".pi/project.json": "{}",
    ".pi/supervision/last-beat": String(NOW - 30 * 60_000),
  });
  const collected = collectSessionHealth({ cwd, pid: 100, now: NOW, env: {} });
  assert.deepEqual(collected.issues, [".pi/supervision/last-beat"]);
});

test("心跳文件读不出时间 = 异常，不是「没跑过」", () => {
  const cwd = workspace({ ".pi/supervision/last-beat": "not-a-timestamp" });
  const collected = collectSessionHealth({ cwd, pid: 100, now: NOW, env: {} });
  assert.deepEqual(collected.issues, [".pi/supervision/last-beat"]);
});

test("守卫关掉时心跳过期不算异常：那时本来就不该有心跳", () => {
  const cwd = workspace({
    ".pi/project.json": "{}",
    ".pi/supervision/last-beat": String(NOW - 30 * 60_000),
  });
  const collected = collectSessionHealth({ cwd, pid: 100, now: NOW, env: { PIFORGE_TURNEND_GUARD: "0" } });
  assert.deepEqual(collected.issues, []);
});

test("collectSessionHealth 读到别人的锁就是只读", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-health-lock-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  /* 用本进程的 pid 当「别人」的反面：传一个不同的 pid 模拟他人持锁。 */
  writeFileSync(join(cwd, ".pi", "session.lock"), process.pid + " " + (NOW - 60_000) + "\n", "utf8");
  const collected = collectSessionHealth({ cwd, pid: process.pid, now: NOW, env: {} });
  assert.equal(collected.readOnly, false);
  const other = collectSessionHealth({ cwd, pid: -1, now: NOW, env: {} });
  assert.equal(other.holderAlive, true);
});
