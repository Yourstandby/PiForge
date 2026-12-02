import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "./sdk-adapter.ts";
import { createDesktopSkillStatsFactory, createSkillStatsRecorder } from "./desktop-skill-stats-extension.ts";
import { parseSkillLog } from "../lib/skill-health.ts";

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

const tempLog = () => path.join(mkdtempSync(path.join(tmpdir(), "pi-skillstats-")), "skill-reads.jsonl");

test("read 命中 .pi/skills/<name>/SKILL.md 时记一行，带 task 与 cwd", () => {
  const logPath = tempLog();
  const { api, fire } = fakePi();
  createDesktopSkillStatsFactory({ logPath, task: "worker-1", cwd: "/repo", now: () => 42 })(api);
  fire("tool_execution_start", { toolName: "read", args: { path: "/repo/.pi/skills/w1-audit/SKILL.md" } });
  assert.deepEqual(parseSkillLog(readFileSync(logPath, "utf8")), [
    { kind: "read", name: "w1-audit", task: "worker-1", cwd: "/repo", at: 42 },
  ]);
});

test("非 read 工具、非 skill 路径都不记", () => {
  const logPath = tempLog();
  const { api, fire } = fakePi();
  createDesktopSkillStatsFactory({ logPath, now: () => 42 })(api);
  fire("tool_execution_start", { toolName: "read", args: { path: "/repo/lib/ansi.ts" } });
  fire("tool_execution_start", { toolName: "write", args: { path: "/repo/.pi/skills/w2/SKILL.md" } });
  fire("tool_execution_start", { toolName: "read", args: {} });
  assert.equal(existsSync(logPath), false);
});

test("多次读同一 skill 累加成多行，聚合与归因由 lib 负责", () => {
  const logPath = tempLog();
  const { api, fire } = fakePi();
  let clock = 100;
  createDesktopSkillStatsFactory({ logPath, task: "worker-1", now: () => (clock += 1) })(api);
  for (let i = 0; i < 3; i += 1) {
    fire("tool_execution_start", { toolName: "read", args: { path: "/repo/.pi/skills/w1/SKILL.md" } });
  }
  assert.equal(parseSkillLog(readFileSync(logPath, "utf8")).length, 3);
});

test("recorder 写盘失败不抛错（统计不该打断工具调用）", () => {
  const recorder = createSkillStatsRecorder({
    logPath: path.join(tmpdir(), "pi-skillstats-missing", "\u0000bad", "x.jsonl"),
    now: () => 1,
  });
  assert.doesNotThrow(() => recorder.record("w1"));
});
