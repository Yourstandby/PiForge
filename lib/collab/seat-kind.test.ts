/**
 * 席位身份：常驻 / 临时 / 外部必须分得开。
 *
 * 踩过的坑：板头「5 个席位，1 个在跑」把 4 张从未启动的内置空位与真实招募混成
 * 一个数，读起来像有 5 个东西在忙。身份要构建时定死，不能每个 UI 各猜一次
 * （id 前缀、placeholder、seat 三个字段各猜法还都不一样）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentKindOf, seatKindCounts, type CollabAgent } from "./model.ts";

const agent = (patch: Partial<CollabAgent>): CollabAgent =>
  ({ id: "x", name: "x", seat: "subagent", parentId: "session:s", ...patch }) as CollabAgent;

test("显式 kind 优先：构建时定死，界面不再推断", () => {
  assert.equal(agentKindOf(agent({ kind: "seat", placeholder: true })), "seat");
  assert.equal(agentKindOf(agent({ kind: "resident", resident: true })), "resident");
  assert.equal(agentKindOf(agent({ kind: "temp" })), "temp");
  assert.equal(agentKindOf(agent({ kind: "fleet", seat: "fleet" })), "fleet");
  assert.equal(agentKindOf(agent({ kind: "parent", seat: "parent", parentId: null })), "parent");
});

test("老数据没有 kind 时按已有字段回退，不能一律算成临时", () => {
  assert.equal(agentKindOf(agent({ placeholder: true })), "seat");
  assert.equal(agentKindOf(agent({ seat: "fleet" })), "fleet");
  assert.equal(agentKindOf(agent({ resident: true })), "resident", "常驻子 Agent 不能被当成一次性");
  assert.equal(agentKindOf(agent({ seat: "parent", parentId: null })), "parent");
  assert.equal(agentKindOf(agent({})), "temp");
});

test("点数分开：占位席位不再冒充在跑的 Agent", () => {
  const counts = seatKindCounts([
    agent({ kind: "parent", seat: "parent", parentId: null }),
    agent({ kind: "seat", placeholder: true }),
    agent({ kind: "seat", placeholder: true }),
    agent({ kind: "resident" }),
    agent({ kind: "temp" }),
    agent({ kind: "temp" }),
    agent({ kind: "fleet", seat: "fleet" }),
  ]);
  assert.deepEqual(counts, { parent: 1, seat: 2, resident: 1, temp: 2, fleet: 1 });
  assert.equal(counts.seat + counts.resident, 3, "常驻席 = 内置空位 + 常驻 Agent");
});

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

test("空位席位点不开空抽屉；Director 卡跟着工具行动", () => {
  const board = read("components/collab/CollabBoard.tsx");
  assert.ok(board.includes("const emptySeat = Boolean(agent.placeholder);"), "空位要单独判定");
  assert.ok(
    board.includes("if (emptySeat) return;"),
    "点空位不能 onSelect：抽屉里按 authorId 取流水，空位永远取不到东西",
  );
  assert.ok(board.includes('data-empty={emptySeat ? "true" : "false"}'), "空位要有可样式化的标记");
  /* 联动最该看见的一层：谁此刻在跑什么。之前 Director 卡只有一句 Working。 */
  assert.ok(board.includes("const pulseByAgent = useMemo("), "最近一次工具调用要按 agent 汇总");
  assert.ok(board.includes("pulse={pulseByAgent[agent.id] ?? null}"), "要传进节点卡");
  assert.ok(board.includes("刚跑 · {pulse.text}"), "节点卡要把这行画出来");
  const css = read("app/collab-patches.css");
  assert.ok(
    css.includes('.pf-collab.pf-collab .node[data-empty="true"] { cursor: default; }'),
    "空位光标要能看出来不可点",
  );
});

test("零子 Agent 时板子自己解释一句，而不是看起来坏了", () => {
  const board = read("components/collab/CollabBoard.tsx");
  assert.ok(
    board.includes("还没有派活：右上「招募」加一个席位，或在左栏输入框直接写任务"),
    "没有子 Agent 时整棵树必然没有连线/传送点，必须有一句人话解释",
  );
});

test("身份角标有颜色、回收池也分得清常驻与临时", () => {
  const css = read("app/collab-patches.css");
  /* 设计稿没有这两个选择器，属于纯新增；但补丁层必须提权到 .pf-collab.pf-collab。 */
  for (const tone of ["resident", "temp"]) {
    assert.ok(
      css.includes('.pf-collab.pf-collab .node-chip[data-tone="' + tone + '"]'),
      "缺少 " + tone + " 角标配色（或没提权）",
    );
  }
  const board = read("components/collab/CollabBoard.tsx");
  assert.ok(
    board.includes('data-tone={agentKindOf(agent) === "resident" ? "resident" : "temp"}'),
    "回收池的行也要标出常驻/临时",
  );
  /* 终态子 Agent（临时席位）本来就进归档池：state 由 SUBAGENT_TERMINAL 判定。 */
  assert.ok(
    board.includes("const archived = real.filter((agent) => agent.state === \"archived\");"),
    "临时席位跑完必须折叠进回收池，而不是继续占主线",
  );
});
