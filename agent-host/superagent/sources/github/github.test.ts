/**
 * P3 第一刀（只读）：GitHub 事件 → Trigger 的映射，以及轮询的去重与读位置。
 *
 * 这里没有网络、没有 token、没有回写：断言的是"同一条评论永远只产生一个 Trigger"，
 * 以及"人的消息与机器人的消息被分得开"—— 后面授权层全压在这两个判断上。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { SuperagentStore } from "../../store.ts";
import { addressedTo, isBot, toTrigger, TEXT_LIMIT, threadOf, type GitHubEvent } from "./read.ts";
import { GitHubSource, type Cursors, type GitHubClient } from "./poll.ts";

const AGENT = ["pi-forge-bot"];
const at = "2026-01-01T10:00:00.000Z";

test("人的 @ 是明确请求；机器人 @ 了也不算", () => {
  const human = toTrigger(
    { kind: "issue_comment", repo: "acme/app", number: 7, commentId: "c1", body: "@pi-forge-bot 这个能修吗", user: { login: "alice", type: "User" }, at, pullRequest: true },
    { agentLogins: AGENT },
  );
  assert.equal(human.human, true);
  assert.equal(human.addressed, "mention");
  assert.equal(human.threads[0]!.id, "acme/app#7");
  assert.equal(human.threads[0]!.source, "github");
  assert.equal(human.channel!.address.kind, "pull_request");
  assert.equal(human.id, "github:acme/app:comment:c1", "评论 id 只认 commentId，重放多少遍都一样");

  const bot = toTrigger(
    { kind: "issue_comment", repo: "acme/app", number: 7, commentId: "c2", body: "@pi-forge-bot 我改好了", user: { login: "dependabot[bot]", type: "Bot" }, at },
    { agentLogins: AGENT },
  );
  assert.equal(bot.human, false);
  // Source 只记事实：机器人 @ 了就是 @ 了。能不能据此授权由 Policy 决定（docs/002 里机器人最多只能产生 inferred 候选）。
  assert.equal(bot.addressed, "mention");
  assert.equal(isBot({ login: "github-actions[bot]" }), true);
  assert.equal(isBot({ login: "alice" }), false);
});

test("@ 的匹配按词边界：foo@bar 不算，带连字符的账号能认出来", () => {
  assert.equal(addressedTo("mail me at foo@pi-forge-bot.com", AGENT), undefined);
  assert.equal(addressedTo("cc @pi-forge-bot.", AGENT), "mention");
  assert.equal(addressedTo("@PI-FORGE-BOT 看看", AGENT), "mention", "大小写不敏感");
  assert.equal(addressedTo(undefined, AGENT), undefined);
});

test("Issue 的正文带标题，且被截到上限", () => {
  const long = "x".repeat(TEXT_LIMIT + 50);
  const trigger = toTrigger(
    { kind: "issue", repo: "acme/app", number: 9, title: "登录偶发 500", body: long, user: { login: "bob" }, at, labels: ["bug"] },
    { agentLogins: AGENT },
  );
  assert.ok(trigger.text.startsWith("登录偶发 500"));
  assert.equal(trigger.text.length, TEXT_LIMIT + 1, "截断后带一个省略号");
  assert.deepEqual(trigger.meta.labels, ["bug"]);
  assert.equal(trigger.addressed, undefined, "没 @ 就不是明确请求");
  assert.equal(threadOf("acme/app", 9), "acme/app#9");
});

function memoryCursors(): Cursors & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (key) => map.get(key), set: (key, value) => void map.set(key, value) };
}

function client(pages: GitHubEvent[][], skipped = 0): GitHubClient & { calls: (string | undefined)[] } {
  const calls: (string | undefined)[] = [];
  let index = 0;
  return {
    calls,
    async list(cursor) {
      calls.push(cursor);
      const items = pages[Math.min(index, pages.length - 1)] ?? [];
      index += 1;
      return { items, cursor: `cursor-${index}`, skipped };
    },
  };
}

test("轮询：同一页读两遍只产生一次 Trigger，读位置只在读完时前进", async () => {
  const events: GitHubEvent[] = [
    { kind: "issue", repo: "acme/app", number: 1, title: "A", user: { login: "alice" }, at },
    { kind: "issue", repo: "acme/app", number: 2, title: "B", user: { login: "bob" }, at },
  ];
  const cursors = memoryCursors();
  const source = new GitHubSource({ client: client([events, events]), cursors, agentLogins: AGENT });

  const first = await source.poll();
  assert.equal(first.triggers.length, 2);
  assert.equal(cursors.get("github-cursor"), "cursor-1");

  const second = await source.poll();
  assert.equal(second.triggers.length, 0, "重放的同一页不再产生 Trigger");
  assert.equal(second.skipped, 2);
});

test("轮询：超过上限的条目下一轮补上，不会静默丢", async () => {
  const events: GitHubEvent[] = [1, 2, 3].map((number) => ({
    kind: "issue" as const, repo: "acme/app", number, title: `第 ${number} 个`, user: { login: "alice" }, at,
  }));
  const cursors = memoryCursors();
  const source = new GitHubSource({ client: client([events, events]), cursors, agentLogins: AGENT, maxPerPoll: 2 });

  const first = await source.poll();
  assert.equal(first.triggers.length, 2);
  assert.equal(cursors.get("github-cursor"), undefined, "没读完就不许前进读位置");

  const second = await source.poll();
  assert.deepEqual(second.triggers.map((trigger) => trigger.meta.number), [3], "剩下的那条这一轮补上");
  assert.ok(cursors.get("github-cursor"), "读完了才前进");
});

test("读位置存在库里，重启后不重放", async () => {
  const store = new SuperagentStore(":memory:");
  const cursors: Cursors = { get: (key) => store.kv.get(key), set: (key, value) => store.kv.set(key, value) };
  const events: GitHubEvent[] = [{ kind: "issue", repo: "acme/app", number: 1, title: "A", user: { login: "alice" }, at }];
  await new GitHubSource({ client: client([events]), cursors, agentLogins: AGENT }).poll();
  assert.equal(store.kv.get("github-cursor"), "cursor-1");
  assert.deepEqual(store.kv.keys(), ["github-cursor"]);
  store.kv.delete("github-cursor");
  assert.equal(store.kv.get("github-cursor"), undefined);
  store.close();
});
