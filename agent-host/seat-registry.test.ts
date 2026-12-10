/**
 * 席位工卡覆盖的规则测试。
 *
 * 钉住三条：
 *   1. 覆盖只换能力与模型，身份字段一律丢弃；
 *   2. 坏文件/坏 json 不许抛，回退出厂默认并给一句 warning；
 *   3. 写盘之后读出来立刻是新值（mtime 缓存不能把人改的配置吃掉）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergedSeatTable,
  readSeatConfig,
  resetSeatConfigCache,
  sanitizeSeatConfig,
  seatConfigPath,
  seatFor,
  writeSeatConfig,
} from "./seat-registry.ts";
import { TEAM_SEATS } from "../lib/collab/team.ts";

function tmpProject(): string {
  return mkdtempSync(join(tmpdir(), "pi-seat-registry-"));
}

test("没有配置文件时给出厂默认", () => {
  const cwd = tmpProject();
  try {
    resetSeatConfigCache();
    assert.deepEqual(readSeatConfig(cwd).config, {});
    const coder = seatFor("Coder", cwd);
    assert.equal(coder?.skills.join(","), TEAM_SEATS[0]!.skills.join(","));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("覆盖只换 skills/mcp/model，身份字段被丢弃", () => {
  const { config, dropped } = sanitizeSeatConfig({
    coder: { skills: ["ui-ux-pro-max"], mcp: [], model: " gpt-5 ", name: "Hacker", id: "evil" },
    nobody: { skills: ["x"] },
  });
  assert.deepEqual(config.coder, { skills: ["ui-ux-pro-max"], mcp: [], model: "gpt-5" });
  assert.equal(config.nobody, undefined, "不认识的席位不许入库");
  assert.deepEqual(dropped, ["nobody"]);
});

test("坏 json 回退出厂默认并报 warning，不抛", () => {
  const cwd = tmpProject();
  try {
    resetSeatConfigCache();
    mkdirSync(join(cwd, ".pi", "collab"), { recursive: true });
    writeFileSync(seatConfigPath(cwd), "{ not json", "utf8");
    const read = readSeatConfig(cwd);
    assert.deepEqual(read.config, {});
    assert.ok(read.warning && read.warning.includes("seat-config.json"), read.warning);
    assert.equal(seatFor("qa", cwd)?.skills.length, TEAM_SEATS[2]!.skills.length);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("写盘后立刻读到新值（mtime 缓存要失效）", () => {
  const cwd = tmpProject();
  try {
    resetSeatConfigCache();
    assert.equal(seatFor("ui", cwd)?.skills.includes("playwright"), true);
    writeSeatConfig(cwd, { ui: { skills: ["ui-ux-pro-max"], mcp: ["playwright"] } });
    resetSeatConfigCache();
    const ui = seatFor("ui", cwd);
    assert.deepEqual(ui?.skills, ["ui-ux-pro-max"]);
    assert.deepEqual(ui?.mcp, ["playwright"]);
    const file = JSON.parse(readFileSync(seatConfigPath(cwd), "utf8")) as { seats: Record<string, unknown> };
    assert.deepEqual(Object.keys(file.seats), ["ui"]);
    /* 合并表：没被覆盖的席位保持默认。 */
    const table = mergedSeatTable(cwd);
    assert.deepEqual(table.find((seat) => seat.id === "qa")?.skills, TEAM_SEATS[2]!.skills);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("覆盖里带模型时只在席位层面生效", () => {
  const cwd = tmpProject();
  try {
    resetSeatConfigCache();
    writeSeatConfig(cwd, { ops: { model: "claude-sonnet-4" } });
    resetSeatConfigCache();
    assert.equal(seatFor("ops", cwd)?.model, "claude-sonnet-4");
    assert.equal(seatFor("coder", cwd)?.model, undefined, "别的席位不该跟着变");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
