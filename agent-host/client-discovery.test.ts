import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLiveDiscovery, removeDiscovery, writeDiscovery } from "./client-discovery.ts";

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "piforge-discovery-"));
  const previous = process.env.PIFORGE_DISCOVERY_DIR;
  process.env.PIFORGE_DISCOVERY_DIR = dir;
  try {
    fn(dir);
  } finally {
    if (previous === undefined) delete process.env.PIFORGE_DISCOVERY_DIR;
    else process.env.PIFORGE_DISCOVERY_DIR = previous;
  }
}

test("写入后能找到自己的 host，remove 之后找不到", () => {
  withDir(() => {
    writeDiscovery({ endpoint: "pipe://a", token: "t", pid: process.pid, startedAt: 1 });
    assert.deepEqual(findLiveDiscovery(), {
      endpoint: "pipe://a",
      token: "t",
      pid: process.pid,
      startedAt: 1,
    });
    removeDiscovery(process.pid);
    assert.equal(findLiveDiscovery(), null);
  });
});

test("多实例取最新的那个（startedAt 大的）", () => {
  withDir(() => {
    writeDiscovery({ endpoint: "pipe://old", token: "t", pid: process.pid, startedAt: 1 });
    writeFileSync(
      join(process.env.PIFORGE_DISCOVERY_DIR!, "host-999999.json"),
      JSON.stringify({ endpoint: "pipe://newer", token: "t", pid: process.pid, startedAt: 2 }),
    );
    assert.equal(findLiveDiscovery()?.endpoint, "pipe://newer");
  });
});

test("pid 已死的残留文件被跳过并清掉", () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, "host-999998.json"),
      JSON.stringify({ endpoint: "pipe://dead", token: "t", pid: 999998, startedAt: 9 }),
    );
    assert.equal(findLiveDiscovery(), null);
    assert.deepEqual(readdirSync(dir), []);
  });
});
