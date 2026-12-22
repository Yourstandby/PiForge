import assert from "node:assert/strict";
import test from "node:test";
import { isConfigPath } from "./config-watcher.ts";

test("isConfigPath：只有配置白名单触发重载", () => {
  // 真配置
  for (const p of ["models.json", "auth.json", "mcp.json", "settings.json", "extensions/foo.ts", "skills/x/SKILL.md", "bin/my-tool.sh"]) {
    assert.equal(isConfigPath(p), true, p);
  }
  // 运行态：30 分钟日志里刷了 182 次 reload 的那批
  for (const p of [
    "piforge-session-cache.json",
    "piforge-session-leaves.json",
    "sidebar-preferences.json",
    "sidebar-preferences.json.tmp-27204-gdq3jeojie",
    "file-writes/01a29ce6-43f7.jsonl",
    "file-writes\\blobs",
    "trust.json",
    "models.json.bak2-2026-11-06T03-31-14-360Z",
    "sessions/--D--Pi--/2026.jsonl",
    "collab/abc.jsonl",
    "session-checkpoints/abc.json",
    "skill-reads.jsonl",
    ".resource-lease",
    "extensions/foo.ts.tmp-1",
    "",
  ]) {
    assert.equal(isConfigPath(p), false, p);
  }
});
