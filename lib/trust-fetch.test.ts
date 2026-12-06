import test from "node:test";
import assert from "node:assert/strict";
import { applyTrustDecision, ensureTrustThenFetch } from "./trust-fetch.ts";

const NEEDS_TRUST = {
  needsTrust: true,
  cwd: "D:\\proj",
  question: "Trust this project?",
  options: [{ id: "trust", label: "Trust", trusted: true, persist: true }],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 记录调用的假 fetch：第一次 (POST, 目标) 回 409 needsTrust，之后成功。 */
function scriptedFetch(replies: Array<Response | (() => Response)>) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const next = replies.shift();
    if (!next) throw new Error("unexpected extra request");
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { impl, calls };
}

test("409 needsTrust：弹卡片 → POST /api/trust → 重试同一条请求", async () => {
  const { impl, calls } = scriptedFetch([
    json(NEEDS_TRUST, 409),
    json({ ok: true }),
    json({ sessionId: "s1" }, 200),
  ]);
  const prompted: unknown[] = [];

  const res = await ensureTrustThenFetch(
    "/api/agent/new",
    { method: "POST", body: JSON.stringify({ cwd: "D:\\proj" }) },
    async (payload) => {
      prompted.push(payload);
      return "trust";
    },
    impl,
  );

  assert.equal(res.status, 200);
  assert.equal(prompted.length, 1, "信任卡片必须弹且只弹一次");
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    ["POST /api/agent/new", "POST /api/trust", "POST /api/agent/new"],
  );
  assert.deepEqual(calls[1].body, { cwd: "D:\\proj", optionId: "trust" });
});

test("用户取消（null）：返回 499 并停止重试，不写脏决策", async () => {
  const { impl, calls } = scriptedFetch([json(NEEDS_TRUST, 409)]);
  const res = await ensureTrustThenFetch(
    "/api/agent/new",
    { method: "POST" },
    async () => null,
    impl,
  );
  assert.equal(res.status, 499);
  assert.equal(calls.length, 1, "取消后不该再发请求");
});

test("不是 trust 的 409 原样返回，不弹卡片", async () => {
  const { impl, calls } = scriptedFetch([json({ error: "session busy" }, 409)]);
  let prompted = 0;
  const res = await ensureTrustThenFetch(
    "/api/agent/new",
    { method: "POST" },
    async () => {
      prompted += 1;
      return "trust";
    },
    impl,
  );
  assert.equal(res.status, 409);
  assert.equal(prompted, 0);
  assert.equal(calls.length, 1);
});

test("applyTrustDecision 把 cwd + optionId 交给 /api/trust", async () => {
  const { impl, calls } = scriptedFetch([json({ ok: true })]);
  const res = await applyTrustDecision("D:\\proj", "trust-session", impl);
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [
    { method: "POST", url: "/api/trust", body: { cwd: "D:\\proj", optionId: "trust-session" } },
  ]);
});
