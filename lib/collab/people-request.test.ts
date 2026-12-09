/**
 * 「要更多人」的申请：必须写进 refs，而不是正文里的一句话。
 *
 * 写进正文就只能靠正则猜，猜错时人看不出异常；写进 refs 才能被 gate 统计、
 * 被 UI 聚合、被派发入口校验。配额判定不在这里（见 agent-host/collab-capacity）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "@contract/domains/board";
import { PEOPLE_REQUEST_REF, openPeopleRequests, peopleRequestOf } from "./people-request.ts";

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

test("交付之后就不算等：artifact / claim 消化掉申请", () => {
  const rows = openPeopleRequests([
    entry({ seq: 1, refs: [PEOPLE_REQUEST_REF] }),
    entry({ seq: 2, kind: "artifact", text: "done" }),
  ]);
  assert.deepEqual(rows, [], "交了东西还挂着「等人手」会让人以为没做完");
});
