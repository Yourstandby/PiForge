import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "./sdk-adapter.ts";
import { createDesktopSkillStatsFactory, createSkillStatsRecorder } from "./desktop-skill-stats-extension.ts";
import { parseReadLog } from "../lib/skill-health.ts";

type Handler = (event: { toolName: string; args?: unknown }) => void;

function fakePi() {
  const handlers = new Map<string, Handler>();
  const api = {
    on: (name: string, handler: Handler) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
  } as unknown as ExtensionAPI;
  return {
    api,
    fire: (name: string, event: { toolName: string; args?: unknown }) => handlers.get(name)?.(event),
  };
}

const statsFile = (cwd: string) => path.join(cwd, ".pi", "skill-reads.jsonl");

test("read 命中 .pi/skills/<name>/SKILL.md 时记一行", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-skillstats-"));
  const { api, fire } = fakePi();
  createDesktopSkillStatsFactory({ cwd, now: () => 42 })(api);
  fire("tool_execution_start", { toolName: "read", args: { path: "/repo/.pi/skills/w1-audit/SKILL.md" } });
  assert.deepEqual(parseReadLog(readFileSync(statsFile(cwd), "utf8")), [{ name: "w1-audit", at: 42 }]);
});

test("非 read 工具、非 skill 路径都不记", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-skillstats-"));
  const { api, fire } = fakePi();
  createDesktopSkillStatsFactory({ cwd, now: () => 42 })(api);
  fire("tool_execution_start", { toolName: "read", args: { path: "/repo/lib/ansi.ts" } });
  fire("tool_execution_start", { toolName: "write", args: { path: "/repo/.pi/skills/w2/SKILL.md" } });
  fire("tool_execution_start", { toolName: "read", args: {} });
  assert.equal(existsSync(statsFile(cwd)), false);
});

test("多次读同一 skill 累加成多行，聚合由 lib 负责", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-skillstats-"));
  const { api, fire } = fakePi();
  let clock = 100;
  createDesktopSkillStatsFactory({ cwd, now: () => (clock += 1) })(api);
  for (let i = 0; i < 3; i += 1) {
    fire("tool_execution_start", { toolName: "read", args: { path: "/repo/.pi/skills/w1/SKILL.md" } });
  }
  assert.equal(parseReadLog(readFileSync(statsFile(cwd), "utf8")).length, 3);
});

test("recorder 写盘失败不抛错（统计不该打断工具调用）", () => {
  const recorder = createSkillStatsRecorder({ cwd: path.join(tmpdir(), "pi-skillstats-missing-root"), now: () => 1 });
  assert.doesNotThrow(() => recorder.record("w1", 0));
});
