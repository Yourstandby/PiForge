import test from "node:test";
import assert from "node:assert/strict";
import {
  releaseReservedSession,
  reservedSessionInfo,
  reserveSession,
} from "./session-reserve.ts";

/** 极简 fetch 桩：按 URL 返回，同时记下都请求了什么。 */
function stubFetch(routes: Array<{ match: RegExp; status?: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET" });
    const hit = routes.find((route) => route.match.test(url));
    const status = hit?.status ?? (hit ? 200 : 404);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => hit?.body ?? {},
      text: async () => JSON.stringify(hit?.body ?? {}),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("同一 cwd 的并发预留只冷启动一次", async () => {
  const { impl, calls } = stubFetch([
    { match: /\/api\/session\/reserve$/, body: { sessionId: "s-1", cwd: "/w", sessionFile: "/w/s.jsonl" } },
  ]);
  const [a, b] = await Promise.all([
    reserveSession("/w", impl),
    reserveSession("/w", impl),
  ]);
  assert.equal(a.sessionId, "s-1");
  assert.equal(b.sessionId, "s-1");
  assert.equal(calls.length, 1, "连点两下不该付两次冷启动");
});

test("预留失败要抛出去，不能返回半个会话", async () => {
  const { impl } = stubFetch([{ match: /reserve$/, status: 500, body: { error: "boom" } }]);
  await assert.rejects(() => reserveSession("/w", impl), /reserve failed \(500\)/);
});

test("预留结果能拼成完整 SessionInfo（空会话也要能认领成标签页）", () => {
  const info = reservedSessionInfo(
    { sessionId: "s-2", cwd: "/w", sessionFile: "/w/a.jsonl" },
    new Date("2025-01-02T03:04:05.000Z"),
  );
  assert.equal(info.id, "s-2");
  assert.equal(info.path, "/w/a.jsonl");
  assert.equal(info.cwd, "/w");
  assert.equal(info.messageCount, 0);
  assert.equal(info.runtime, "pi");
  assert.equal(info.created, "2025-01-02T03:04:05.000Z");
});

test("放掉占位会话：说过话就不删", async () => {
  const { impl, calls } = stubFetch([
    { match: /\/api\/sessions\?/, body: { sessions: [{ id: "s-3", messageCount: 2 }] } },
  ]);
  assert.equal(await releaseReservedSession("s-3", impl), false);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 0);
});

test("放掉占位会话：仍然空着才删", async () => {
  const { impl, calls } = stubFetch([
    { match: /\/api\/sessions\?/, body: { sessions: [{ id: "s-4", messageCount: 0 }] } },
    { match: /\/api\/sessions\/s-4$/, body: { ok: true } },
  ]);
  assert.equal(await releaseReservedSession("s-4", impl), true);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
});

test("读不到会话列表时不误删", async () => {
  const { impl, calls } = stubFetch([]);
  assert.equal(await releaseReservedSession("s-5", impl), false);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 0);
});
