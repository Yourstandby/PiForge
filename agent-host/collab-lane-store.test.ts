import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hydrateLane, readLane, recordLane } from "./collab-lane-store.ts";
import { primeLane, resetLanesForTest } from "./collab-lane.ts";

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
/**
 * 泳道是**跨进程**的事实：面板在另一个进程里切到协作，本进程内存里可能还
 * 停在 solo。曾经 hydrateLane 只在内存为空时才读板，于是「人说是协作模式，
 * Director 却拿着 solo 工具集自己改文件、自己跑，一次都不派人」。refresh 是
 * 裁工具出口唯一该用的读法：板上的结论必须压过内存。
 */
test("refresh 以板为准：内存里是 solo、板上写着 collab，就要返回 collab", () => {
  recordLane("s-refresh", "collab", undefined, agentDir);
  resetLanesForTest();
  /* 先在内存里造一个「本进程自己切过」的状态，模拟重启前后的错位。 */
  primeLane("s-refresh", "solo");
  assert.equal(hydrateLane("s-refresh", agentDir), "solo");
  assert.equal(hydrateLane("s-refresh", agentDir, { refresh: true }), "collab");
  /* refresh 之后内存也要改判，下一次普通读法拿到的是同一个答案。 */
  assert.equal(hydrateLane("s-refresh", agentDir), "collab");
});

