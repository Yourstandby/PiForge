#!/usr/bin/env node
/**
 * Collab Board 热路径基准：v1（第一版写法）vs v2（当前实现）。
 *
 * 每个场景跑 5 轮取中位数（单轮噪声在 Windows 上能差 30%），
 * 另加两行「下限探针」，把 post 的成本拆成 系统调用 与 序列化 两块 ——
 * 这样能看出还剩多少可压，而不是笼统地说「更快了」。
 *
 * 用法：node scripts/bench-collab-board.mjs [--entries 100000] [--posts 5000] [--reads 20000]
 */
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
const ROUNDS = 5;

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
    return this.entries.filter((entry) => entry.seq > since).slice(0, Math.min(BOARD_MAX_PAGE, limit));
  }
}

const fmt = (ms) => (ms >= 100 ? `${ms.toFixed(1)} ms` : `${ms.toFixed(2)} ms`);
const perOp = (ms, ops) => `${((ms * 1000) / ops).toFixed(2)} µs/次`;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

function timed(fn) {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

async function medianOf(fn) {
  const samples = [];
  for (let round = 0; round < ROUNDS; round++) samples.push(await fn(round));
  return median(samples);
}

const root = mkdtempSync(join(tmpdir(), "pi-bench-board-"));
const rows = [];
try {
  const writeRoot = join(root, "write");
  mkdirSync(writeRoot, { recursive: true });
  const textOf = (i) => `第 ${i} 条：lib/ansi.ts 已被占用`;

  // 写入：每轮换新文件，避免把上一轮的数据算进本次加载。
  const postV2 = await medianOf((round) => {
    const board = new CollabBoard({ sessionId: "bench", file: join(writeRoot, `v2-${round}.jsonl`) });
    const ms = timed(() => {
      for (let i = 0; i < POST_ROUNDS; i++) board.post({ author, kind: "note", text: textOf(i) });
    });
    board.close();
    return ms;
  });
  const postV1 = await medianOf((round) => {
    const board = new NaiveBoard(join(writeRoot, `v1-${round}.jsonl`));
    return timed(() => {
      for (let i = 0; i < POST_ROUNDS; i++) board.post(textOf(i));
    });
  });

  // 读取：同一块预热好的黑板，翻页位置在 0..600 里滚动。
  const readBoard = new CollabBoard({ sessionId: "bench", file: join(writeRoot, "read.jsonl") });
  for (let i = 0; i < 800; i++) readBoard.post({ author, kind: "note", text: textOf(i) });
  const naiveReadBoard = new NaiveBoard(join(writeRoot, "read-naive.jsonl"));
  for (let i = 0; i < 800; i++) naiveReadBoard.post(textOf(i));

  const readV2 = await medianOf(() =>
    timed(() => {
      let sum = 0;
      for (let i = 0; i < READ_ROUNDS; i++) sum += readBoard.read({ since: i % 600, limit: 20 }).entries.length;
      return sum;
    }),
  );
  const readV1 = await medianOf(() =>
    timed(() => {
      let sum = 0;
      for (let i = 0; i < READ_ROUNDS; i++) sum += naiveReadBoard.read(i % 600, 20).length;
      return sum;
    }),
  );

  // 冷启动：COLD_ENTRIES 行的真实文件，只看解析尾部的收益。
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
  let coldHead = 0;
  const coldV2 = await medianOf(() => {
    const started = performance.now();
    const board = new CollabBoard({ sessionId: "cold", file: coldFile });
    board.read({ since: 0, limit: 20 });
    coldHead = board.head;
    board.close();
    return performance.now() - started;
  });
  const coldV1 = await medianOf(() => {
    const board = new NaiveBoard(coldFile);
    const started = performance.now();
    board.load();
    board.read(0, 20);
    return performance.now() - started;
  });

  // 下限探针：把 post 拆成「系统调用」与「序列化」两块，看还剩多少可压。
  const prebuilt = [];
  for (let i = 0; i < POST_ROUNDS; i++) {
    prebuilt.push(
      JSON.stringify({ seq: i + 1, at: Date.now(), author, kind: "note", text: textOf(i) }) + "\n",
    );
  }
  const syscallOnly = await medianOf((round) => {
    const file = join(writeRoot, `probe-${round}.jsonl`);
    const fd = openSync(file, "a");
    try {
      return timed(() => {
        for (let i = 0; i < POST_ROUNDS; i++) writeSync(fd, prebuilt[i], null, "utf8");
      });
    } finally {
      closeSync(fd);
    }
  });
  const serializeOnly = await medianOf(() =>
    timed(() => {
      for (let i = 0; i < POST_ROUNDS; i++) {
        JSON.stringify({ seq: i + 1, at: Date.now(), author, kind: "note", text: textOf(i) });
      }
    }),
  );

  rows.push({
    metric: `写入 ${POST_ROUNDS} 条（热路径）`,
    v1: `${fmt(postV1)} · ${Math.round(POST_ROUNDS / (postV1 / 1000))} 条/s`,
    v2: `${fmt(postV2)} · ${Math.round(POST_ROUNDS / (postV2 / 1000))} 条/s`,
    gain: `${(postV1 / postV2).toFixed(1)}×`,
  });
  rows.push({
    metric: `读取 ${READ_ROUNDS} 次 read(since,20)`,
    v1: `${fmt(readV1)} · ${perOp(readV1, READ_ROUNDS)}`,
    v2: `${fmt(readV2)} · ${perOp(readV2, READ_ROUNDS)}`,
    gain: `${(readV1 / readV2).toFixed(1)}×`,
  });
  rows.push({
    metric: `冷启动 ${COLD_ENTRIES.toLocaleString()} 行 / ${(coldBytes / 1048576).toFixed(1)} MB`,
    v1: fmt(coldV1),
    v2: fmt(coldV2),
    gain: `${(coldV1 / coldV2).toFixed(1)}×`,
  });

  console.log(`Collab Board 热路径基准（每项 ${ROUNDS} 轮取中位数，同一份数据、同一批语义）\n`);
  const widths = [40, 30, 30, 8];
  console.log(["场景", "v1 第一版", "v2 当前实现", "提升"].map((cell, i) => cell.padEnd(widths[i])).join(""));
  console.log(widths.map((width) => "-".repeat(width)).join(" "));
  for (const row of rows) {
    console.log([row.metric, row.v1, row.v2, row.gain].map((cell, i) => cell.padEnd(widths[i])).join(""));
  }
  console.log(`\n成本拆解（同一批 ${POST_ROUNDS} 条，仅作下限参考）`);
  console.log(`  纯 writeSync（行已预构建）  ${fmt(syscallOnly)}`);
  console.log(`  纯 JSON.stringify           ${fmt(serializeOnly)}`);
  console.log(`  完整 post                   ${fmt(postV2)}`);
  console.log(
    `  → 系统调用占 ${((syscallOnly / postV2) * 100).toFixed(0)}%，序列化占 ${((serializeOnly / postV2) * 100).toFixed(0)}%`,
  );
  console.log(`\n冷启动 head 校验：${coldHead}（应为 ${COLD_ENTRIES}）`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
