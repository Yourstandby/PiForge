/**
 * 交付落板的纯判定：这一轮到底该不该补一条 artifact。
 *
 * 钉的是归属与去重这两件事 —— 它们正是"靠人记得写"会出错的地方：
 *   1. 别人的提交不许算成本会话的交付（同仓多会话是常态）；
 *   2. 已经写过的交付不许再写一遍（重放、重连、模型自己写过）；
 *   3. 没有提交就不写（空 artifact 会把交付条数灌水）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  SCRIBE_REF_PREFIX,
  commitsOfSession,
  planScribe,
  scribedCommits,
  sessionOf,
} from "./delivery-scribe.ts";

const NOW = 1_000_000_000;

function commit(sha: string, at: number, message = "fix: x") {
  return { sha, message, at };
}

test("trailer 能认出会话 id，大小写与缩进都不挑", () => {
  assert.equal(sessionOf(commit("a1", 0, "fix: x\n\nPiForge-Session: s1")), "s1");
  assert.equal(sessionOf(commit("a1", 0, "  PiForge-Session:   s2  ")), "s2", "缩进与多余空格都要容忍");
  assert.equal(sessionOf(commit("a1", 0, "fix: 未标记")), null);
});

test("归属优先看 trailer：别人的提交即使落在我这轮的时间窗里也不算我的", () => {
  const commits = [
    commit("aaaa111", NOW - 1_000, "fix: 我的\n\nPiForge-Session: s1"),
    commit("bbbb222", NOW - 500, "fix: 别人的\n\nPiForge-Session: s2"),
    commit("cccc333", NOW - 400, "chore: 没标记"),
  ];
  assert.deepEqual(
    commitsOfSession({ sessionId: "s1", commits, since: NOW - 10_000, now: NOW }),
    ["aaaa111", "cccc333"],
  );
});

test("没 trailer 的旧提交只按时间窗认，窗外的一律不认", () => {
  const commits = [commit("dddd444", NOW - 60_000), commit("eeee555", NOW - 100)];
  assert.deepEqual(
    commitsOfSession({ sessionId: "s1", commits, since: NOW - 10_000, now: NOW }),
    ["eeee555"],
  );
});

test("板上已有的交付覆盖了短 sha 与全 sha：不许重复落板", () => {
  const covered = scribedCommits([
    { kind: "artifact", refs: ["commit:1234567890abcdef"] },
    { kind: "note", refs: ["commit:ffffff0", "verify:0:npm test"] },
  ]);
  assert.ok(covered.has("1234567890abcdef"));
  assert.ok(covered.has("ffffff0"));

  const plan = planScribe({
    sessionId: "s1",
    commits: [commit("123456789", NOW - 100)],
    entries: [{ kind: "artifact", refs: ["commit:1234567890abcdef"] }],
    since: NOW - 10_000,
    now: NOW,
  });
  assert.equal(plan, null, "同一笔提交已经落过板，就不该再写一条");
});

test("没有提交就不写：空 artifact 会把交付条数灌水", () => {
  assert.equal(
    planScribe({ sessionId: "s1", commits: [], entries: [], since: NOW - 10_000, now: NOW }),
    null,
  );
});

test("该写的时候给出排序稳定的判重锚点", () => {
  const plan = planScribe({
    sessionId: "s1",
    commits: [commit("bbb222", NOW - 100), commit("aaa111", NOW - 200)],
    entries: [],
    since: NOW - 10_000,
    now: NOW,
  });
  assert.deepEqual(plan?.pending, ["bbb222", "aaa111"]);
  assert.equal(plan?.ref, SCRIBE_REF_PREFIX + "aaa111,bbb222", "锚点排序固定，重放时同一批提交得到同一个字符串");
});

test("同一条锚点已经在板上：重放不再写第二遍", () => {
  const entries = [{ kind: "artifact" as const, refs: [SCRIBE_REF_PREFIX + "aaa111"] }];
  assert.equal(
    planScribe({ sessionId: "s1", commits: [commit("aaa111", NOW - 100)], entries, since: NOW - 10_000, now: NOW }),
    null,
  );
});
