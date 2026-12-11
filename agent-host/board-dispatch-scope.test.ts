import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import { getCollabBoard } from "./collab-board.ts";
import {
  dispatchHint,
  dispatchSeatAgents,
  isScopeNudge,
  planSeatDispatch,
  preflightDispatch,
  resetBoardDispatchForTest,
} from "./board-dispatch.ts";

/**
 * 这一组测的是"接线"，不是纯函数：范围判不了的时候，Host 必须既不 spawn，
 * 又在板上留下可勾选的催办。只测 resolveChangeScope 会漏掉真正的风险 ——
 * 判断做对了但没接进派发路径。
 */
const agentDir = mkdtempSync(join(tmpdir(), "pi-board-scope-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const INDEX = ["lib/a.ts", "lib/b.ts", "components/Card.tsx", "package.json"];

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 7,
    at: 1_000,
    kind: "task",
    text: "@coder 实现 backpressure",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

function boardEntries(sessionId: string): BoardEntry[] {
  const page = getCollabBoard(agentDir, sessionId).read() as { entries?: BoardEntry[] };
  return page.entries ?? [];
}

test("范围写得清：照常派活", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "s-ok",
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    index: INDEX,
    spawn: async (input) => {
      spawned.push(input.name);
      return {};
    },
  });
  assert.deepEqual(started, ["Coder"]);
  assert.deepEqual(spawned, ["Coder"]);
});

test("没声明范围：一个都不派，并在板上留催办", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  const started = await dispatchSeatAgents({
    sessionId: "s-nofiles",
    entry: entry({ text: "@coder 改一下那个东西" }),
    cwd: "/repo",
    index: INDEX,
    spawn: async (input) => {
      spawned.push(input.name);
      return {};
    },
  });
  assert.deepEqual(started, []);
  assert.deepEqual(spawned, []);
  const nudge = boardEntries("s-nofiles").find((row) => (row.refs ?? []).includes("blocked-missing-scope"));
  assert.ok(nudge, "拒绝必须留痕，否则表面上像没安排人");
  assert.match(nudge!.text, /范围没写清/);
  assert.ok((nudge!.refs ?? []).some((ref) => ref === "reason:no-files"));
});

test("范围命中并发共享的热文件：同样拦下", async () => {
  resetBoardDispatchForTest();
  const spawned: string[] = [];
  await dispatchSeatAgents({
    sessionId: "s-hot",
    entry: entry({ assign: [{ seat: "Ops", task: "改依赖", files: ["package.json"] }] }),
    cwd: "/repo",
    index: INDEX,
    spawn: async (input) => {
      spawned.push(input.name);
      return {};
    },
  });
  assert.deepEqual(spawned, []);
  const nudge = boardEntries("s-hot").find((row) => (row.refs ?? []).includes("blocked-missing-scope"));
  assert.ok(nudge);
  assert.ok((nudge!.refs ?? []).some((ref) => ref === "reason:hot-file"));
  /* 催办必须带可重派的骨架：候选就是被拦下的那个热文件（真实索引算出来的，不是猜的）。 */
  assert.deepEqual(nudge!.assign, [{ seat: "Ops", task: "改依赖", files: ["package.json"] }]);
  /* 但它自己不是派活：带 assign 的催办若照原样派出去，等于绕过人工确认又送一遍。 */
  assert.equal(isScopeNudge(nudge!), true);
  assert.deepEqual(planSeatDispatch(nudge!), []);
});

test("预检把「没派出去」说给调用方听，而不是静默", async () => {
  resetBoardDispatchForTest();
  /**
   * 派活是 fire-and-forget 的：被拦下时工具结果只有"写板成功"，模型会以为活派出去了。
   *
   * index 用空集：这一条钉的是"点名了但范围写不清 → 拦下 + 说明"。索引里有代码文件时
   * Host 会自动导流（把可改的文件分给 Coder/UI），那是 derives 自己的用例，别混进来。
   */
  const refused = await preflightDispatch({
    sessionId: "s-pre-no",
    entry: entry({ text: "@coder 改一下那个东西" }),
    cwd: "/repo",
    index: [],
  });
  assert.equal(refused.intent, true, "认出了席位就算有派活意图");
  assert.equal(refused.willDispatch, false);
  assert.deepEqual(refused.seats, ["Coder"]);
  assert.match(refused.note ?? "", /改动范围/);

  const passed = await preflightDispatch({
    sessionId: "s-pre-yes",
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    index: INDEX,
  });
  assert.equal(passed.willDispatch, true);
  assert.deepEqual(passed.files, ["lib/a.ts"]);
  /**
   * 派成功的时候也得留一句话。不说，模型就把这次 post 当成"只是留了个备注"，
   * 转手自己把席位的活干完 —— 席位没被拉起来也看不出来，因为活确实做完了。
   */
  assert.match(dispatchHint(passed) ?? "", /已交给席位：Coder/);
  assert.match(dispatchHint(passed) ?? "", /不要自己上手/);
  assert.equal(dispatchHint(refused), ("⚠ 未派活：") + refused.note);

  /*
   * 普通 note 不是派活：不该被标成「未派活」，否则每条记录都挂一条告警。
   *
   * index 同样给空集：索引里只要有一个可改的代码文件，Host 的自动导流就会把它派给
   * Coder/UI —— 那是有意的（人说了话没点名），与本条要钉的「普通 note 不算派活」无关。
   */
  const plain = await preflightDispatch({
    sessionId: "s-pre-plain",
    entry: entry({ kind: "note", text: "这轮看完了，没问题" }),
    cwd: "/repo",
    index: [],
  });
  assert.equal(plain.intent, false);
  assert.equal(plain.note, null);
  assert.equal(dispatchHint(plain), null, "普通 note 不挂告警：每条都挂等于没告警");
  assert.deepEqual(boardEntries("s-pre-no"), [], "预检不许写板");
});

test("索引读不出来也不派：宁可不动，不在没判范围的情况下开工", async () => {
  resetBoardDispatchForTest();
  const started = await dispatchSeatAgents({
    sessionId: "s-noindex",
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/a.ts"] }] }),
    cwd: "/repo",
    loadIndex: async () => {
      throw new Error("磁盘挂了");
    },
    spawn: async () => ({}),
  });
  assert.deepEqual(started, []);
});
