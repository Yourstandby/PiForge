/**
 * 「要更多人」的申请：必须写进 refs，而不是正文里的一句话。
 *
 * 写进正文就只能靠正则猜，猜错时人看不出异常；写进 refs 才能被 gate 统计、
 * 被 UI 聚合、被派发入口校验。配额判定不在这里（见 agent-host/collab-capacity）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardEntry } from "@contract/domains/board";
import {
  PEOPLE_REQUEST_REF,
  QUOTA_DENIED_REF,
  openPeopleRequests,
  peopleRequestOf,
  quotaDenialOf,
  quotaDenialsByAuthor,
} from "./people-request.ts";

const entry = (patch: Partial<BoardEntry>): BoardEntry =>
  ({ seq: 1, at: 0, kind: "task", text: "x", author: { id: "subagent:a", name: "Coder", role: "subagent" }, ...patch }) as BoardEntry;

test("认出申请：refs 里有 request:people 才算", () => {
  assert.equal(peopleRequestOf(entry({ refs: ["task:t1"] })), null);
  const parsed = peopleRequestOf(entry({ refs: [PEOPLE_REQUEST_REF, "scope:lib/a.ts, lib/b.ts", "budget:20000"] }));
  assert.deepEqual(parsed, {
    seq: 1,
    authorId: "subagent:a",
    scope: ["lib/a.ts", "lib/b.ts"],
    budget: 20000,
  });
});

test("坏 ref 不致命：非法预算当作没写，范围照样带出来", () => {
  const parsed = peopleRequestOf(entry({ refs: [PEOPLE_REQUEST_REF, "budget:abc", "scope:x"] }));
  assert.equal(parsed?.budget, null);
  assert.deepEqual(parsed?.scope, ["x"]);
});

test("还在等人的申请：只留每人最后一条", () => {
  const rows = openPeopleRequests([
    entry({ seq: 1, refs: [PEOPLE_REQUEST_REF, "budget:100"] }),
    entry({ seq: 2, refs: [PEOPLE_REQUEST_REF, "budget:900"] }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.budget, 900, "后写的覆盖先写的：预算会改口");
});

test("配额拒绝是黑板事实：认得出原因，并能盖掉旧的拒绝", () => {
  const denied = quotaDenialOf(
    entry({ kind: "note", refs: [QUOTA_DENIED_REF, "reason:fanout"], text: "at most 4 running sub-agents" }),
  );
  assert.deepEqual(denied, { seq: 1, authorId: "subagent:a", reason: "fanout", detail: "at most 4 running sub-agents" });

  /* 重新申请 ⇒ 旧拒绝作废：口径是「最近一次尝试的结论」。 */
  const afterRetry = quotaDenialsByAuthor([
    entry({ seq: 1, kind: "note", refs: [QUOTA_DENIED_REF, "reason:depth"], text: "x" }),
    entry({ seq: 2, refs: [PEOPLE_REQUEST_REF, "budget:1000"] }),
  ]);
  assert.equal(afterRetry.size, 0, "重新申请后不该还挂着「配额已满」");

  const stillDenied = quotaDenialsByAuthor([
    entry({ seq: 1, refs: [PEOPLE_REQUEST_REF] }),
    entry({ seq: 2, kind: "note", refs: [QUOTA_DENIED_REF, "reason:budget"], text: "too big" }),
  ]);
  assert.equal(stillDenied.get("subagent:a")?.reason, "budget");
});

test("被拒之后界面不再假装在等人手", () => {
  const board = readFileSync(join(process.cwd(), "components/collab/CollabBoard.tsx"), "utf8");
  assert.ok(
    board.includes("const waitingForHelp = (awaiting?.has(agent.id) ?? false) && denial === null;"),
    "被拒时要把「等人手」让位给「配额已满」：脉冲会让人以为还在排队",
  );
  assert.ok(board.includes('data-tone="deny"'), "拒绝要有独立角标");
  const css = readFileSync(join(process.cwd(), "app/collab-patches.css"), "utf8");
  assert.ok(css.includes('.node-chip[data-tone="deny"]'), "拒绝角标要红，与琥珀区分");
  const host = readFileSync(join(process.cwd(), "agent-host/subagents.ts"), "utf8");
  assert.ok(host.includes("quota:denied"), "Host 拒绝时要留痕，否则界面只能猜");
});

test("在等人手的人不计入「运行中」：gate 与板头都不把他算成在干活", () => {
  const model = readFileSync(join(process.cwd(), "lib/collab/model.ts"), "utf8");
  /* 口径决定过的：他还 active，但手上没在推进 —— 算进 running 会让
     「没有运行中的 Agent」永远差一个数，也把"排队"说成"干活"。 */
  assert.ok(
    model.includes("const awaitingChildren = new Set(openPeopleRequests(input.board ?? []).map((request) => request.authorId));"),
    "要先从黑板算出在等人手的人",
  );
  assert.ok(
    model.includes('const running = children.filter((child) => child.state === "active" && !awaitingChildren.has(child.id));'),
    "running 与 counts.active 都要排除他们",
  );
});

test("席位任务书教它怎么申请，且明确「发完不要停」", () => {
  const team = readFileSync(join(process.cwd(), "lib/collab/team.ts"), "utf8");
  /* 不写这段，模型遇到缺人手只有两种坏选择：停着等（链路挂死）或自己全揽（超预算）。 */
  assert.ok(team.includes("request:people"), "任务书要给出申请用的 ref");
  assert.ok(team.includes("scope:<"), "要要求写清打算覆盖的文件");
  assert.ok(team.includes("发完不要停"), "申请后要继续做不冲突的部分，而不是空等");
});

test("等人手与卡死在界面上分开：状态点转琥珀，不催人按停止", () => {
  const board = readFileSync(join(process.cwd(), "components/collab/CollabBoard.tsx"), "utf8");
  assert.ok(board.includes("const waitingForHelp = (awaiting?.has(agent.id) ?? false) && denial === null;"), "要单独判定（且被配额拒时让位）");
  assert.ok(board.includes('data-awaiting={waitingForHelp ? "true" : "false"}'), "要留可样式化的标记");
  const css = readFileSync(join(process.cwd(), "app/collab-patches.css"), "utf8");
  assert.ok(
    css.includes('.node[data-awaiting="true"] .node-dot { background: #B45309 !important; }'),
    "红点会让人以为出错了：等人手时转琥珀",
  );
});

test("交付之后就不算等：artifact / claim 消化掉申请", () => {
  const rows = openPeopleRequests([
    entry({ seq: 1, refs: [PEOPLE_REQUEST_REF] }),
    entry({ seq: 2, kind: "artifact", text: "done" }),
  ]);
  assert.deepEqual(rows, [], "交了东西还挂着「等人手」会让人以为没做完");
});
