/**
 * worker 状态行的**写者**：协议校验、追加语义、目录穿越防护。
 *
 * 这些断言的意义不在函数本身，而在「读者终于有东西可读」：写进去的行必须能被
 * lib/collab/crew-status.ts 的 parseStatusLog 认出来，否则面板徽标还是空壳。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendCrewStatus, CREW_STATUS_PREFIXES } from "./crew-status-log.ts";
import { parseStatusLine, parseStatusLog, reconcileCrewState } from "../lib/collab/crew-status.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "piforge-crew-status-"));
}

test("前缀白名单与读侧解析器同一组词", () => {
  /* 不能拿硬编码字面量跟自己比：读侧删掉一个状态，这条仍然会绿。
     真正的对偶是「写侧承认的每个前缀，读侧都能解析出同一个状态」。 */
  for (const prefix of CREW_STATUS_PREFIXES) {
    const parsed = parseStatusLine(prefix + ": 测试一行", 1);
    assert.ok(parsed, "读侧不认识写侧承认的前缀：" + prefix);
    assert.equal(parsed.state, prefix);
  }
});

test("非法前缀被拒，且不建文件", () => {
  const cwd = workspace();
  const written = appendCrewStatus({ cwd, agentId: "coder", line: "progress: 我看了一眼" });
  assert.equal(written.ok, false);
  assert.match(String(written.reason), /必须/);
  assert.equal(existsSync(join(cwd, ".pi", "crew", "coder.status")), false);
});

test("合法行写进去之后 parseStatusLog 能读回来", () => {
  const cwd = workspace();
  const written = appendCrewStatus({ cwd, agentId: "coder", line: "blocked: 等 coder 的 worktree 建好" });
  assert.equal(written.ok, true);
  const path = join(cwd, ".pi", "crew", "coder.status");
  assert.equal(written.path, path);

  const events = parseStatusLog(readFileSync(path, "utf8"));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.state, "blocked");
  assert.equal(events[0]!.text, "等 coder 的 worktree 建好");
  assert.equal(reconcileCrewState(events, Date.now()).state, "blocked");
});

test("同一 agent 连写两次是两行，后一行覆盖当前态", () => {
  const cwd = workspace();
  assert.equal(appendCrewStatus({ cwd, agentId: "qa", line: "working: 接手 验收" }).ok, true);
  assert.equal(appendCrewStatus({ cwd, agentId: "qa", line: "done: 验收通过" }).ok, true);

  const text = readFileSync(join(cwd, ".pi", "crew", "qa.status"), "utf8");
  assert.equal(text.trim().split(/\r?\n/).length, 2);
  const events = parseStatusLog(text);
  assert.equal(events.length, 2);
  const current = reconcileCrewState(events, Date.now());
  assert.equal(current.state, "done");
  assert.equal(current.settled, true);
});

test("agentId 含 ../ 或路径分隔符被拒（防目录穿越）", () => {
  const cwd = workspace();
  for (const agentId of ["../escape", "a/b", "a\\b", ".."]) {
    const written = appendCrewStatus({ cwd, agentId, line: "working: 试一下" });
    assert.equal(written.ok, false, agentId);
    assert.match(String(written.reason), /agentId/);
  }
  assert.equal(existsSync(join(cwd, ".pi", "crew")), false);
});

test("跨行内容被拒：状态行是协议，一行就是一行", () => {
  const cwd = workspace();
  const written = appendCrewStatus({ cwd, agentId: "coder", line: "working: 第一行\nblocked: 第二行" });
  assert.equal(written.ok, false);
  assert.equal(existsSync(join(cwd, ".pi", "crew", "coder.status")), false);
});
