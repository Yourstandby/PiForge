import test from "node:test";
import assert from "node:assert/strict";
import { fetchHandoffOrigin, requestHandoff } from "./session-handoff-api.ts";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

test("requestHandoff: POST 到 /handoff，带上 runtime 与 cwd", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return jsonResponse({
      sessionId: "rpi-new",
      path: "/tmp/h.jsonl",
      recordPath: "/tmp/h.record.json",
      runtime: "rpi",
      turns: 3,
      droppedTurns: 1,
    });
  }) as unknown as typeof fetch;

  const result = await requestHandoff("old", { runtime: "rpi", cwd: "D:/p" }, { fetchImpl });
  assert.equal(result.sessionId, "rpi-new");
  assert.equal(calls[0]!.url, "/api/sessions/old/handoff");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { runtime: "rpi", cwd: "D:/p" });
});

test("requestHandoff: Host 报错时抛出可读错误", async () => {
  const fetchImpl = (async () =>
    jsonResponse({ error: "源会话里没有可转交的消息" }, false, 500)) as unknown as typeof fetch;
  await assert.rejects(
    requestHandoff("old", { runtime: "pi", cwd: "D:/p" }, { fetchImpl, }),
    /没有可转交的消息/,
  );
});

test("fetchHandoffOrigin: 有记录就返回来源信息，没有返回 null", async () => {
  const withRecord = (async () =>
    jsonResponse({
      record: {
        fromSessionId: "rpi-old",
        toRuntime: "pi",
        turns: 12,
        droppedTurns: 3,
        at: "2026-01-02T03:04:05.000Z",
      },
    })) as unknown as typeof fetch;
  const origin = await fetchHandoffOrigin("new", { fetchImpl: withRecord });
  assert.ok(origin);
  assert.equal(origin.fromRuntime, "rpi");
  assert.equal(origin.toRuntime, "pi");
  assert.equal(origin.turns, 12);
  assert.equal(origin.droppedTurns, 3);

  const empty = (async () => jsonResponse({ record: null })) as unknown as typeof fetch;
  assert.equal(await fetchHandoffOrigin("new", { fetchImpl: empty }), null);

  const broken = (async () => jsonResponse({}, false, 500)) as unknown as typeof fetch;
  assert.equal(await fetchHandoffOrigin("new", { fetchImpl: broken }), null);
});
