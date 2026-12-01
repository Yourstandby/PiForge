import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FabricHistory, HISTORY_SAMPLES, historyKey, historyPath } from "./history.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-history-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("标签键与顺序无关，空标签归到一个桶", () => {
  assert.equal(historyKey(["gpu", "build"]), historyKey(["build", "gpu"]));
  assert.equal(historyKey([]), "*");
  assert.equal(historyKey([" Build ", "build"]), "build");
});

test("中位耗时：奇数取中间，偶数取两者均值", () => {
  const { dir, cleanup } = tempDir();
  try {
    const history = new FabricHistory(dir);
    for (const ms of [10_000, 30_000, 20_000]) history.record(["build"], ms, true, 1);
    assert.equal(history.p50(["build"]), 20_000);
    history.record(["build"], 60_000, true, 2);
    assert.equal(history.p50(["build"]), 25_000);
    assert.equal(history.p50(["gpu"]), null);
  } finally {
    cleanup();
  }
});

test("样本数有上限，不会无限长", () => {
  const { dir, cleanup } = tempDir();
  try {
    const history = new FabricHistory(dir);
    for (let index = 0; index < HISTORY_SAMPLES + 10; index += 1) history.record(["build"], index, true, index);
    const entry = history.snapshot()["build"];
    assert.equal(entry?.samples.length, HISTORY_SAMPLES);
  } finally {
    cleanup();
  }
});

test("文件坏掉当作没历史，不抛", () => {
  const { dir, cleanup } = tempDir();
  try {
    const file = historyPath(dir);
    mkdirSync(join(dir, "fabric"), { recursive: true });
    writeFileSync(file, "{not json", "utf8");
    const history = new FabricHistory(dir);
    assert.equal(history.p50(["build"]), null);
    history.record(["build"], 1_000, true, 1);
    assert.equal(history.p50(["build"]), 1_000);
  } finally {
    cleanup();
  }
});

test("落盘后新实例能读到（跨重启可用）", () => {
  const { dir, cleanup } = tempDir();
  try {
    new FabricHistory(dir).record(["build"], 42_000, true, 1);
    assert.equal(new FabricHistory(dir).p50(["build"]), 42_000);
  } finally {
    cleanup();
  }
});
