import test from "node:test";
import assert from "node:assert/strict";
import { groupHitsBySession, mcpTextOf, parseSessionSearchResult } from "./search-sessions.ts";

function wrapped(payload: unknown): unknown {
  return [{ type: "text", text: JSON.stringify(payload) }];
}

test("正常结果解析出 matches / sessionsScanned / truncated", () => {
  const outcome = parseSessionSearchResult(
    wrapped({ matches: [{ sessionId: "s1", role: "user", text: "hi" }], sessionsScanned: 12, truncated: true }),
  );
  assert.equal(outcome.ok, true);
  assert.ok(outcome.ok);
  assert.equal(outcome.payload.matches.length, 1);
  assert.equal(outcome.payload.sessionsScanned, 12);
  assert.equal(outcome.payload.truncated, true);
});

test("缺字段时给安全默认值，不把 undefined 漏给前端", () => {
  const outcome = parseSessionSearchResult(wrapped({}));
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.payload, { matches: [], sessionsScanned: 0, truncated: false });
});

test("非对象 match 被过滤，不污染列表", () => {
  const outcome = parseSessionSearchResult(wrapped({ matches: [{ sessionId: "a" }, null, "oops", 3] }));
  assert.ok(outcome.ok);
  assert.equal(outcome.payload.matches.length, 1);
});

test("信封坏了要报错而不是返回空列表（否则 UI 会当成没搜到）", () => {
  assert.equal(parseSessionSearchResult(null).ok, false);
  assert.equal(parseSessionSearchResult([{ type: "image", data: "x" }]).ok, false);
  assert.equal(parseSessionSearchResult([{ type: "text", text: "not json" }]).ok, false);
  assert.equal(parseSessionSearchResult([{ type: "text", text: "[]" }]).ok, false);
});

test("groupHitsBySession: 同一会话只占一行，保留首次命中顺序", () => {
  const grouped = groupHitsBySession([
    { sessionId: "s1", path: "/a.jsonl", cwd: "/repo", role: "user", text: "第一处" },
    { sessionId: "s2", path: "/b.jsonl", cwd: "/repo", role: "assistant", text: "别处" },
    { sessionId: "s1", path: "/a.jsonl", cwd: "/repo", role: "toolResult", text: "第二处" },
  ]);
  assert.equal(grouped.length, 2);
  assert.deepEqual(grouped.map((entry) => entry.sessionId), ["s1", "s2"]);
  assert.equal(grouped[0]!.hits, 2);
  assert.equal(grouped[0]!.snippet, "第一处");
  assert.equal(grouped[0]!.role, "user");
});

test("groupHitsBySession: 缺 id 或 path 的命中丢弃", () => {
  const grouped = groupHitsBySession([
    { path: "/only-path.jsonl", text: "x" },
    { sessionId: "no-path", text: "y" },
    { sessionId: "ok", path: "/ok.jsonl", text: "多\n行   片段" },
  ]);
  assert.deepEqual(grouped.map((entry) => entry.sessionId), ["ok"]);
  assert.equal(grouped[0]!.snippet, "多 行 片段");
});

test("mcpTextOf 只认 text 块", () => {
  assert.equal(mcpTextOf([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "a");
  assert.equal(mcpTextOf([{ type: "image" }]), null);
  assert.equal(mcpTextOf("nope"), null);
});
