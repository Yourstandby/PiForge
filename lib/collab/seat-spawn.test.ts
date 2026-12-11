import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "../../contract/domains/board.ts";
import {
  DISPATCH_FAILED_REF,
  DISPATCH_MISS_REF,
  alreadyTried,
  pendingSeatMisses,
  pendingSeatSpawns,
  seatFailText,
  seatMissText,
  seatTargetOf,
} from "./seat-spawn.ts";

function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 1,
    author: { id: "human", name: "我", role: "" },
    kind: "note",
    text: "随便写点",
    refs: [],
    ...over,
  } as BoardEntry;
}

function fail(seq: number, seatName: string, cause = "Fleet is full (limit 8)"): BoardEntry {
  return entry({ seq, text: seatFailText(seatName, cause), refs: [DISPATCH_FAILED_REF] });
}

test("派活按席位派：assign:ui 摘出席位 ui，正文原样交给任务书", () => {
  const out = pendingSeatSpawns([entry({ seq: 3, text: "查一遍视觉问题", refs: ["assign:ui"] })]);
  assert.deepEqual(out, [{ seatId: "ui", seq: 3, text: "查一遍视觉问题" }]);
});

test("同一席位多条派活只留最新一条（旧的被取代，不重复拉起）", () => {
  const out = pendingSeatSpawns([
    entry({ seq: 2, text: "第一版", refs: ["assign:ui"] }),
    entry({ seq: 4, text: "第二版", refs: ["assign:ui"] }),
    entry({ seq: 5, text: "第三版", refs: ["assign:ui"] }),
  ]);
  assert.deepEqual(out, [{ seatId: "ui", seq: 5, text: "第三版" }]);
});

test("已经有更晚的失败记录 → 这条派活不再重试（重挂载不刷屏）", () => {
  const board = [entry({ seq: 2, text: "查一遍视觉问题", refs: ["assign:ui"] }), fail(3, "UI")];
  assert.equal(alreadyTried(board, { seatId: "ui", seq: 2, text: "查一遍视觉问题" }), true);
  assert.deepEqual(pendingSeatSpawns(board), []);
});

test("失败记录早于派活 → 那是一次新尝试，照常拉起", () => {
  const board = [fail(1, "UI"), entry({ seq: 2, text: "再来一次", refs: ["assign:ui"] })];
  assert.deepEqual(pendingSeatSpawns(board), [{ seatId: "ui", seq: 2, text: "再来一次" }]);
});

test("别家的 dispatch:failed 不算这条派活的账：正文没点名这个席位就不算试过", () => {
  const board = [
    entry({ seq: 2, text: "查一遍视觉问题", refs: ["assign:ui"] }),
    entry({ seq: 3, text: "席位 Coder 拉起失败：no cwd", refs: [DISPATCH_FAILED_REF] }),
    entry({ seq: 4, text: "ui 又挂了", refs: [DISPATCH_FAILED_REF] }),
  ];
  assert.deepEqual(pendingSeatSpawns(board), [{ seatId: "ui", seq: 2, text: "查一遍视觉问题" }]);
});

test("普通记录、认不出的席位、@ 陌生人一律不派", () => {
  assert.deepEqual(pendingSeatSpawns([entry({ seq: 1, text: "普通记录", refs: ["src/a.ts"] })]), []);
  assert.deepEqual(pendingSeatSpawns([entry({ seq: 1, text: "x", refs: ["assign:designer"] })]), []);
  assert.deepEqual(pendingSeatSpawns([entry({ seq: 1, text: "@someone 你好" })]), []);
  assert.equal(alreadyTried([], { seatId: "designer", seq: 1, text: "x" }), true);
});

/**
 * 派活归谁拉起：口径锁在这三条里。
 *
 * 模型用 board 工具写的派活，Host 在写板出口已经派过了（agent-host/board-dispatch.ts，
 * 会改文件的席位各开一棵 worktree）。面板再跟一手就是两个 worker 抢同一批文件 ——
 * 一条派活只归一方。
 */
test("模型写的派活（parent / subagent / fleet / worker）不由面板拉起：Host 已派过", () => {
  for (const role of ["parent", "subagent", "fleet", "worker", "Parent"]) {
    const board = [
      entry({
        seq: 5,
        text: "改登录页",
        refs: ["assign:coder"],
        author: { id: "agent:s1", name: "主 Agent", role } as BoardEntry["author"],
      }),
    ];
    assert.deepEqual(pendingSeatSpawns(board), [], role);
  }
});

test("人写的派活（role=user，或历史记录没写角色）由面板拉起", () => {
  for (const role of ["user", ""]) {
    const board = [
      entry({
        seq: 5,
        text: "改登录页",
        refs: ["assign:coder"],
        author: { id: "human", name: "我", role } as BoardEntry["author"],
      }),
    ];
    assert.deepEqual(pendingSeatSpawns(board), [{ seatId: "coder", seq: 5, text: "改登录页" }], role);
  }
});

test("同一席位最新一条被 Host 接管 → 人写的老派活也不再跟（已被取代）", () => {
  const board = [
    entry({ seq: 3, text: "人写的旧版", refs: ["assign:ui"] }),
    entry({
      seq: 6,
      text: "模型写的新版",
      refs: ["assign:ui"],
      author: { id: "agent:s1", name: "主 Agent", role: "parent" } as BoardEntry["author"],
    }),
  ];
  assert.deepEqual(pendingSeatSpawns(board), []);
});

test("认不出席位的派活要留一条 miss：以前这里静默跳过，板上像派成功了", () => {
  const board = [
    entry({ seq: 7, text: "@小林 附件 404 你看下", refs: ["assign:9f2c1b40-aa11-4d2e-9c33"] }),
  ];
  assert.deepEqual(pendingSeatMisses(board), [{ seatRef: "9f2c1b40-aa11-4d2e-9c33", seq: 7 }]);
  assert.deepEqual(pendingSeatSpawns(board), []);
});

test("认得出的席位、普通人（to:<agentId>）都不算 miss", () => {
  const board = [
    entry({ seq: 1, text: "查一遍视觉问题", refs: ["assign:ui"] }),
    entry({ seq: 2, text: "@spare-1 帮我看下", refs: ["to:spare-1"] }),
    entry({ seq: 3, text: "普通记录", refs: ["src/a.ts"] }),
  ];
  assert.deepEqual(pendingSeatMisses(board), []);
});

test("已经写过 miss → 同一条不再重写（重挂载不刷屏）", () => {
  const board = [
    entry({ seq: 7, text: "@小林 你看下", refs: ["assign:spare-1"] }),
    entry({ seq: 8, text: seatMissText("spare-1", 7), refs: [DISPATCH_MISS_REF] }),
  ];
  assert.deepEqual(pendingSeatMisses(board), []);
});

test("同一个坏 id 写了三条 → 只写一条 miss；更晚的新记录才另算", () => {
  const board = [
    entry({ seq: 7, text: "第一版", refs: ["assign:spare-1"] }),
    entry({ seq: 9, text: "第二版", refs: ["assign:spare-1"] }),
    entry({ seq: 10, text: seatMissText("spare-1", 9), refs: [DISPATCH_MISS_REF] }),
  ];
  assert.deepEqual(pendingSeatMisses(board), []);
  const later = [...board, entry({ seq: 12, text: "第三版", refs: ["assign:seat:spare-1"] })];
  assert.deepEqual(pendingSeatMisses(later), [{ seatRef: "spare-1", seq: 12 }]);
});

/**
 * 人点名预设席位 → 直接派给那个常驻席位（写 assign:<seat>），不新建待批准卡。
 *
 * 判据必须保守：认错一位就是把活派给了别人的席位（烧 token、改错文件），
 * 所以「认不出」一律返回 null，退回原来那张临时席位卡。
 */
test("正文开头 @Coder → 派给常驻席位 coder，正文去掉 point 名后原样留下", () => {
  assert.deepEqual(seatTargetOf("@Coder 修一下 a.ts"), { seatId: "coder", task: "修一下 a.ts" });
});

test("没点名任何席位 → null（照旧走新建卡的原流程）", () => {
  assert.equal(seatTargetOf("帮我看看这个"), null);
});

test("点了不认识的名字 → null：认不出就退回原流程，不能乱派", () => {
  assert.equal(seatTargetOf("@NotASeat 看一下"), null);
});

test("句中的 @ 也认，但只认整词：@ui的 / @coder@example.com / 纯点名 一律不派", () => {
  assert.deepEqual(seatTargetOf("这个 404 还没好，@UI 你看下"), { seatId: "ui", task: "这个 404 还没好，你看下" });
  assert.equal(seatTargetOf("@ui的 改一下"), null);
  assert.equal(seatTargetOf("发给 @coder@example.com 问问"), null);
  assert.equal(seatTargetOf("@QA"), null, "只有点名没有正文：不知道要干什么，退回原流程");
  assert.equal(seatTargetOf("   "), null);
  assert.equal(seatTargetOf(""), null);
});
