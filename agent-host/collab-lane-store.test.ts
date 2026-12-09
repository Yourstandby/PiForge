import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLane, recordLane } from "./collab-lane-store.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-lane-store-"));
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

test("没有模式记录就是 solo：默认值必须是「不裁工具」", () => {
  assert.equal(readLane("never-touched", agentDir), "solo");
});

test("切到协作会落进黑板，重启后还读得到", () => {
  recordLane("s-collab", "collab", undefined, agentDir);
  assert.equal(readLane("s-collab", agentDir), "collab");
});

test("来回切以最后一条为准（append-only 黑板，从板尾读）", () => {
  recordLane("s-flip", "collab", undefined, agentDir);
  recordLane("s-flip", "solo", undefined, agentDir);
  recordLane("s-flip", "collab", undefined, agentDir);
  assert.equal(readLane("s-flip", agentDir), "collab");
});

test("会话之间互不影响", () => {
  recordLane("s-a", "collab", undefined, agentDir);
  assert.equal(readLane("s-b", agentDir), "solo");
});
