/**
 * 值守员的护栏：账本、幂等、只补人写的、失败只留一条。
 *
 * 这些都是"错了会真的烧 token / 抢文件"的判据，所以逐条钉住，而不是等线上排查。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import {
  claim,
  claimedThrough,
  readLedger,
  startWatchLoop,
  sweepSession,
  watchableAssignments,
  watchLedgerPath,
  writeLedger,
  type WatchLedger,
} from "./collab-watch.ts";

function entry(seq: number, text: string, refs: string[], role = "user"): BoardEntry {
  return {
    seq,
    at: seq,
    author: { id: role === "user" ? "u1" : "parent", name: role, role: role as BoardEntry["author"]["role"] },
    kind: "note",
    text,
    refs,
  };
}

function fakeBoard(entries: BoardEntry[]) {
  const posted: Array<{ text: string; refs: string[] }> = [];
  return {
    posted,
    read: () => ({ sessionId: "s1", entries, head: entries.length }),
    post: (input: { text: string; refs?: string[] }) => {
      posted.push({ text: input.text, refs: input.refs ?? [] });
      return entry(999, input.text, input.refs ?? []);
    },
    sessionId: "s1",
  };
}

function withDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "collab-watch-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("账本落盘后仍记得进度：重启不重放整块黑板", () => {
  withDir((dir) => {
    assert.equal(watchLedgerPath(dir), join(dir, "watch", "ledger.json"));
    assert.deepEqual(readLedger(dir), { sessions: {} });
    writeLedger(dir, claim({ sessions: {} }, "s1", { seatId: "ui", seq: 7, at: 1, outcome: "done" }));
    const again = readLedger(dir);
    assert.equal(claimedThrough(again, "s1", "ui"), 7);
    assert.equal(claimedThrough(again, "s1", "coder"), 0);
    /* 坏账本 = 空账本：宁可重放一次，也不静默永久失效。 */
    writeLedger(dir, { sessions: {} });
  });
});

test("只补人写的：模型侧写板已经由 Host 派过，值守员不许再派一份", () => {
  const ledger: WatchLedger = { sessions: {} };
  const board = [
    entry(3, "@ui 改一下", ["assign:ui"], "user"),
    entry(4, "@coder 修一下", ["assign:coder"], "parent"),
  ];
  const todo = watchableAssignments(ledger, "s1", board.filter((row) => row.author.role === "user"));
  assert.deepEqual(todo.map((row) => row.seatId), ["ui"]);
});

test("同一席位只派最新一条，且派过的 seq 不再派", () => {
  const board = [entry(1, "@ui 第一次", ["assign:ui"]), entry(5, "@ui 第二次", ["assign:ui"])];
  const ledger: WatchLedger = { sessions: {} };
  assert.deepEqual(watchableAssignments(ledger, "s1", board), [{ seatId: "ui", seq: 5, text: "@ui 第二次" }]);
  const after = claim(ledger, "s1", { seatId: "ui", seq: 5, at: 1, outcome: "done" });
  assert.deepEqual(watchableAssignments(after, "s1", board), []);
});

test("扫一遍：派成功记账；已在场记 skipped；不重复派", () => withDir(async (dir) => {
  const board = fakeBoard([entry(2, "@coder 收尾", ["assign:coder"])]);
  const spawned: string[] = [];
  const deps = {
    stateDir: dir,
    boardOf: () => board,
    spawn: async (input: { name: string; task: string }) => {
      spawned.push(input.name);
      return { ok: true, text: "ok" };
    },
  };
  const first = await sweepSession(deps, "s1");
  assert.deepEqual(first.map((row) => row.outcome), ["done"]);
  assert.equal(spawned.length, 1);
  /* 第二遍：账本已记，一次都不该再派。 */
  const second = await sweepSession(deps, "s1");
  assert.deepEqual(second, []);
  assert.equal(spawned.length, 1);
}));

test("席位已在场：记 skipped，不算失败，也不拉起第二份", async () => withDir(async (dir) => {
  const board = fakeBoard([entry(2, "@ui 看下", ["assign:ui"])]);
  const spawned: string[] = [];
  const rows = await sweepSession(
    { stateDir: dir, boardOf: () => board, spawn: async () => { spawned.push("x"); return { ok: true, text: "" }; }, seated: () => true },
    "s1",
  );
  assert.deepEqual(rows.map((row) => row.outcome), ["skipped"]);
  assert.deepEqual(spawned, []);
  assert.deepEqual(board.posted, []);
}));

test("派活失败：黑板留一条失败事实，同一派活只留一条", async () => withDir(async (dir) => {
  const board = fakeBoard([entry(2, "@qa 跑一遍", ["assign:qa"])]);
  const deps = {
    stateDir: dir,
    boardOf: () => board,
    spawn: async () => ({ ok: false, text: "", error: "Fleet is full" }),
  };
  const rows = await sweepSession(deps, "s1");
  assert.deepEqual(rows.map((row) => row.outcome), ["failed"]);
  assert.equal(board.posted.length, 1);
  assert.match(board.posted[0]!.text, /拉起失败：Fleet is full/);
  assert.deepEqual(board.posted[0]!.refs, ["dispatch:failed"]);
  /* 再扫一遍：账本挡在前面，不会写第二条。 */
  await sweepSession(deps, "s1");
  assert.equal(board.posted.length, 1);
}));

test("循环能停：stop 之后不再扫", async () => {
  let calls = 0;
  const loop = startWatchLoop({
    stateDir: mkdtempSync(join(tmpdir(), "collab-watch-loop-")),
    sessions: () => {
      calls += 1;
      return [];
    },
    spawn: async () => ({ ok: true, text: "" }),
    boardOf: () => ({ read: () => ({ sessionId: "s", entries: [], head: 0 }), post: () => entry(1, "", []), sessionId: "s" }),
    intervalMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  loop.stop();
  const seen = calls;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, seen, "stop 之后不该再有 tick");
  assert.ok(seen >= 1, "至少扫过一次");
});

test("研判层：只说了目标 → 写一条 assign 记录 → 同一轮就派给该席位", () => withDir(async (dir) => {
  const entries: BoardEntry[] = [entry(1, "把协作页的任务流按状态分组，缺省只显示在跑和卡住的", ["goal"])];
  const posted: Array<{ text: string; refs: string[]; role: string }> = [];
  const board = {
    sessionId: "s1",
    read: () => ({ sessionId: "s1", entries, head: entries.length }),
    post: (input: { text: string; refs?: string[]; author: { role: string } }) => {
      posted.push({ text: input.text, refs: input.refs ?? [], role: input.author.role });
      const created = entry(entries.length + 1, input.text, input.refs ?? [], input.author.role);
      entries.push(created);
      return created;
    },
  };
  const spawned: string[] = [];
  const routed: number[] = [];
  const rows = await sweepSession(
    {
      stateDir: dir,
      boardOf: () => board,
      spawn: async ({ name }: { name: string }) => { spawned.push(name); return { ok: true, text: "" }; },
      router: {
        goals: (boardEntries: readonly BoardEntry[]) => boardEntries.filter((row) => (row.refs ?? []).includes("goal")).map((row) => ({ seq: row.seq, text: row.text })),
        assessedRef: "goal:assessed",
        route: async (goal: { seq: number }) => { routed.push(goal.seq); return { seatId: "ui", text: "按状态分组" }; },
      },
    },
    "s1",
  );
  assert.deepEqual(routed, [1], "目标研判一次");
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0]!.refs, ["assign:ui", "goal:assessed"]);
  assert.equal(posted[0]!.role, "user", "派工记录要让人/面板都认得出来");
  assert.deepEqual(rows.map((row) => row.seatId), ["ui"], "同一轮就把席位拉起来，不等下一次扫描");
  assert.deepEqual(spawned, ["UI"]);
}));
test("研判层：模型跳过也要记账，板上不留派工，也不反复调模型", () => withDir(async (dir) => {
  const entries: BoardEntry[] = [entry(1, "把协作页的任务流按状态分组，缺省只显示在跑和卡住的", ["goal"])];
  const posted: string[][] = [];
  const board = {
    sessionId: "s1",
    read: () => ({ sessionId: "s1", entries, head: entries.length }),
    post: (input: { text: string; refs?: string[] }) => {
      posted.push(input.refs ?? []);
      return entry(entries.length + 1, input.text, input.refs ?? []);
    },
  };
  let calls = 0;
  const deps = {
    stateDir: dir,
    boardOf: () => board,
    spawn: async () => ({ ok: true, text: "" }),
    router: {
      goals: (boardEntries: readonly BoardEntry[]) =>
        boardEntries.filter((row) => (row.refs ?? []).includes("goal")).map((row) => ({ seq: row.seq, text: row.text })),
      assessedRef: "goal:assessed",
      route: async () => { calls += 1; return null; },
    },
  };
  const first = await sweepSession(deps, "s1");
  assert.deepEqual(first, [], "研判跳过：不派席位");
  assert.equal(claimedThrough(readLedger(dir), "s1", ";target"), 1, "跳过的目标也要记账");
  assert.deepEqual(posted, []);
  await sweepSession(deps, "s1");
  assert.equal(calls, 1, "记了账，不再反复调模型");
}));
