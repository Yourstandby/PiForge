/**
 * GitHub 客户端：条件请求 + 通知要再取一次正文（通知里没有作者）。
 * 全部用假 fetch，不发真请求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubClient } from "./client.ts";
import type { FetchLike } from "./poll.ts";

function response(status: number, body?: unknown, etag?: string) {
  return {
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "etag" ? (etag ?? null) : null) },
    json: async () => body,
  };
}

function fakeFetch(routes: Record<string, (init?: { headers?: Record<string, string> }) => ReturnType<typeof response>>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const route = routes[url];
    if (!route) return response(404);
    return route(init);
  };
  return { fetchImpl, calls };
}

const BASE = "https://api.test";
const NOTIFICATIONS = `${BASE}/repos/acme/app/notifications?all=true&per_page=50`;

test("条件请求：第二次带上 ETag，304 直接返回空页且读位置不变", async () => {
  let seen: string | undefined;
  const { fetchImpl, calls } = fakeFetch({
    [NOTIFICATIONS]: (init) => {
      seen = init?.headers?.["if-none-match"];
      return seen ? response(304, undefined, "etag-2") : response(200, [], "etag-1");
    },
  });
  const client = createGitHubClient({ repo: "acme/app", token: "t", fetch: fetchImpl, baseUrl: BASE });
  const first = await client.list(undefined);
  assert.equal(first.cursor, "etag-1");
  assert.equal(calls[0]!.headers.authorization, "Bearer t");

  const second = await client.list("etag-1");
  assert.equal(seen, "etag-1");
  assert.deepEqual(second.items, []);
  assert.equal(second.cursor, "etag-1", "304 不改读位置");
});

test("评论通知：再取一次评论正文，拿到作者/正文/时间", async () => {
  const { fetchImpl } = fakeFetch({
    [NOTIFICATIONS]: () => response(200, [
      { subject: { type: "PullRequest", title: "修 bug", url: `${BASE}/repos/acme/app/pulls/7`, latest_comment_url: `${BASE}/repos/acme/app/issues/comments/99` }, updated_at: "2026-01-01T00:00:00Z" },
    ], "etag-1"),
    [`${BASE}/repos/acme/app/issues/comments/99`]: () => response(200, {
      id: 99, body: "@pi-forge-bot 这个能修吗", user: { login: "alice", type: "User" }, created_at: "2026-01-01T10:00:00Z", html_url: "https://github.com/acme/app/pull/7#c99",
    }),
  });
  const page = await createGitHubClient({ repo: "acme/app", fetch: fetchImpl, baseUrl: BASE }).list(undefined);
  assert.equal(page.items.length, 1);
  const event = page.items[0]!;
  assert.equal(event.kind, "issue_comment");
  assert.equal(event.kind === "issue_comment" && event.commentId, "99");
  assert.equal(event.kind === "issue_comment" && event.number, 7);
  assert.equal(event.kind === "issue_comment" && event.pullRequest, true);
  assert.deepEqual(event.user, { login: "alice", type: "User" });
});

test("Issue 通知：取 Issue 本身，labels 带出来；不认识的通知类型计 skipped", async () => {
  const { fetchImpl } = fakeFetch({
    [NOTIFICATIONS]: () => response(200, [
      { subject: { type: "Issue", title: "登录 500", url: `${BASE}/repos/acme/app/issues/3` }, updated_at: "2026-01-01T00:00:00Z" },
      { subject: { type: "Release", title: "v1", url: `${BASE}/repos/acme/app/releases/1` }, updated_at: "2026-01-01T00:00:00Z" },
    ]),
    [`${BASE}/repos/acme/app/issues/3`]: () => response(200, {
      number: 3, title: "登录 500", body: "偶发", user: { login: "bob" }, created_at: "2026-01-01T09:00:00Z",
      html_url: "https://github.com/acme/app/issues/3", labels: [{ name: "bug" }],
    }),
  });
  const page = await createGitHubClient({ repo: "acme/app", fetch: fetchImpl, baseUrl: BASE }).list(undefined);
  assert.equal(page.items.length, 1);
  const event = page.items[0]!;
  assert.equal(event.kind, "issue");
  assert.deepEqual(event.kind === "issue" && event.labels, ["bug"]);
  assert.equal(page.skipped, 1, "Release 不是工作入口，计一次 skipped");
});

test("取正文失败只跳过那一条，不让整页挂掉；接口报错则抛出来", async () => {
  const { fetchImpl } = fakeFetch({
    [NOTIFICATIONS]: () => response(200, [
      { subject: { type: "Issue", title: "坏的", url: `${BASE}/repos/acme/app/issues/4` }, updated_at: "x" },
      { subject: { type: "Issue", title: "好的", url: `${BASE}/repos/acme/app/issues/5` }, updated_at: "x" },
    ]),
    [`${BASE}/repos/acme/app/issues/5`]: () => response(200, { number: 5, title: "好的", body: "", user: { login: "bob" }, created_at: "2026-01-01T09:00:00Z" }),
  });
  const page = await createGitHubClient({ repo: "acme/app", fetch: fetchImpl, baseUrl: BASE }).list(undefined);
  assert.equal(page.items.length, 1);
  assert.equal(page.skipped, 1);

  const failing = createGitHubClient({ repo: "acme/app", baseUrl: BASE, fetch: (async () => response(500)) as FetchLike });
  await assert.rejects(() => failing.list(undefined), /GitHub 500/);
});
