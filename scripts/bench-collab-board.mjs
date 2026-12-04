#!/usr/bin/env node
/**
 * Collab Board 热路径基准：v1（第一版写法）vs v2（当前实现）。
 *
 * 两类实现都在同一个文件上跑同一批语义操作，数字可以直接对比：
 *   - v1：每次 post 都 appendFileSync（open/close 一手一脚），冷启动把整个
 *         文件读进来逐行 JSON.parse，read 用 filter + slice 扫全量；
 *   - v2：常开写句柄、倒读 64 KiB 块只解析尾部 500 行、seq 二分 + 提前 break。
 *
 * 用法：node scripts/bench-collab-board.mjs [--entries 100000]
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { CollabBoard } from "../agent-host/collab-board.ts";
import { BOARD_MAX_ENTRIES, BOARD_MAX_PAGE } from "../contract/domains/board.ts";

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? Number(args[index + 1]) : fallback;
};
const COLD_ENTRIES = argOf("--entries", 100_000);
const POST_ROUNDS = argOf("--posts", 5_000);
const READ_ROUNDS = argOf("--reads", 20_000);

const author = { id: "bench", name: "bench", role: "parent" };

/** v1：第一版实现的写法（保留它只为对比，勿改语义）。 */
class NaiveBoard {
  constructor(file) {
    this.file = file;
    this.entries = [];
    this.nextSeq = 1;
    this.loaded = false;
  }
  load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!readFileSync) return;
    let raw = "";
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        this.entries.push(entry);
        if (entry.seq >= this.nextSeq) this.nextSeq = entry.seq + 1;
      } catch {
        // 坏行跳过
      }
    }
    if (this.entries.length > BOARD_MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - BOARD_MAX_ENTRIES);
    }
  }
  post(text) {
    this.load();
    const entry = { seq: this.nextSeq++, at: Date.now(), author, kind: "note", text };
    appendFileSync(this.file, JSON.stringify(entry) + "\n", "utf8");
    this.entries.push(entry);
    if (this.entries.length > BOARD_MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - BOARD_MAX_ENTRIES);
    }
    return entry;
  }
  read(since, limit) {
    this.load();
    return this.entries
      .filter((entry) => entry.seq > since)
      .slice(0, Math.min(BOARD_MAX_PAGE, limit));
  }
}

function time(name, fn) {
  const started = performance.now();
  const extra = fn();
  return { name, ms: performance.now() - started, extra };
}

function fmt(ms) {
  return ms >= 100 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(2)} ms`;
}

const root = mkdtempSync(join(tmpdir(), "pi-bench-board-"));
const rows = [];
try {
  // 1. 热路径写入：常开句柄 vs 每次 open/close。
  const writeRoot = join(root, "write");
  mkdirSync(writeRoot, { recursive: true });
  const v2 = new CollabBoard({ sessionId: "bench", file: join(writeRoot, "v2.jsonl") });
  const v1 = new NaiveBoard(join(writeRoot, "v1.jsonl"));
  const postV2 = time("post", () => {
    for (let i = 0; i < POST_ROUNDS; i++) {
      v2.post({ author, kind: "note", text: `第 ${i} 条：lib/ansi.ts 已被占用` });
    }
  });
  const postV1 = time("post", () => {
    for (let i = 0; i < POST_ROUNDS; i++) v1.post(`第 ${i} 条：lib/ansi.ts 已被占用`);
  });
  v2.close();

  // 2. 热路径读取：二分 + 提前 break vs filter 全量。
  const readV2 = time("read", () => {
    let sum = 0;
    for (let i = 0; i < READ_ROUNDS; i++) {
      sum += v2.read({ since: i % 600, limit: 20 }).entries.length;
    }
    return sum;
  });
  const readV1 = time("read", () => {
    let sum = 0;
    for (let i = 0; i < READ_ROUNDS; i++) {
      sum += v1.read(i % 600, 20).length;
    }
    return sum;
  });

  // 3. 冷启动：COLD_ENTRIES 行的真实文件，只看解析尾部的收益。
  const coldFile = join(writeRoot, "cold.jsonl");
  const lines = [];
  for (let i = 1; i <= COLD_ENTRIES; i++) {
    lines.push(
      JSON.stringify({
        seq: i,
        at: Date.now(),
        author: { id: "worker-" + (i % 8), name: "worker", role: "worker" },
        kind: i % 7 === 0 ? "claim" : "note",
        text: `worker-${i % 8} 处理 ${i}：agent-host/collab-board.ts 热路径`,
      }),
    );
  }
  writeFileSync(coldFile, lines.join("\n") + "\n", "utf8");
  const coldBytes = readFileSync(coldFile).byteLength;
  const coldV2 = time("load", () => {
    const board = new CollabBoard({ sessionId: "cold", file: coldFile });
    const page = board.read({ since: 0, limit: 20 });
    board.close();
    return page;
  });
  const coldV1 = time("load", () => {
    const board = new NaiveBoard(coldFile);
    board.load();
    return board.read(0, 20);
  });
  const coldHeadV2 = coldV2.extra.head;

  rows.push({
    metric: `写入 ${POST_ROUNDS} 条（热路径）`,
    v1: `${fmt(postV1.ms)} · ${Math.round(POST_ROUNDS / (postV1.ms / 1000))} 条/s`,
    v2: `${fmt(postV2.ms)} · ${Math.round(POST_ROUNDS / (postV2.ms / 1000))} 条/s`,
    gain: `${(postV1.ms / postV2.ms).toFixed(2)}×`,
  });
  rows.push({
    metric: `读取 ${READ_ROUNDS} 次 read(since,20)`,
    v1: `${fmt(readV1.ms)} · ${((readV1.ms * 1000) / READ_ROUNDS).toFixed(2)} µs/次`,
    v2: `${fmt(readV2.ms)} · ${((readV2.ms * 1000) / READ_ROUNDS).toFixed(2)} µs/次`,
    gain: `${(readV1.ms / readV2.ms).toFixed(2)}×`,
  });
  rows.push({
    metric: `冷启动加载 ${COLD_ENTRIES.toLocaleString()} 行 / ${(coldBytes / 1048576).toFixed(1)} MB`,
    v1: fmt(coldV1.ms),
    v2: fmt(coldV2.ms),
    gain: `${(coldV1.ms / coldV2.ms).toFixed(1)}×`,
  });

  console.log("Collab Board 热路径基准（同一份数据、同样的调用语义）\n");
  const widths = [40, 30, 30, 8];
  const header = ["场景", "v1 第一版", "v2 当前实现", "提升"];
  console.log(header.map((cell, i) => cell.padEnd(widths[i])).join(""));
  console.log(widths.map((width) => "-".repeat(width)).join(" "));
  for (const row of rows) {
    console.log([row.metric, row.v1, row.v2, row.gain].map((cell, i) => cell.padEnd(widths[i])).join(""));
  }
  console.log(`\n冷启动 head 校验：${coldHeadV2}（应为 ${COLD_ENTRIES}）`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
