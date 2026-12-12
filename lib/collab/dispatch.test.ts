import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "@contract/domains/board";
import { allowsWork, buildDispatchMessage, dispatchBoardEntry, seatRoster, stopCollabAgent, warmSession } from "./dispatch.ts";

const entry: BoardEntry = {
  seq: 7,
  at: 1_700_000_000_000,
  author: { id: "you", name: "You", role: "user" },
  kind: "task",
  text: "把同步路径重构成批量写入",
  refs: ["src/sync/a.ts", "src/sync/b.ts"],
};

type Call = { url: string; body: unknown };

/** 装一个只会按剧本回话的 fetch：调用序列、请求体、URL 都记下来。 */
function stubFetch(script: Array<{ status: number; body?: unknown } | "hang">) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  let index = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const step = script[index] ?? script[script.length - 1]!;
    index += 1;
    if (step === "hang") {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }
    return new Response(JSON.stringify(step.body ?? {}), {
      status: step.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("停 Agent 按席位分流：子 Agent 走自己的 stop，Director 才走会话 abort", async () => {
  /* 原先一律 abortSession(agentId)：herdr/subagent 的 id 打进会话接口只会 404。 */
  const stub = stubFetch([
    { status: 200, body: { ok: true } },
    { status: 200, body: { ok: true } },
    { status: 200, body: { ok: true } },
  ]);
  try {
    assert.equal(await stopCollabAgent({ id: "herdr-1", seat: "fleet" }, "s1"), true);
    assert.equal(await stopCollabAgent({ id: "subagent-1", seat: "subagent" }, "s1"), true);
    assert.equal(await stopCollabAgent({ id: "session:s1", seat: "parent" }, "s1"), true);
    assert.deepEqual(stub.calls.map((call) => [call.url, call.body]), [
      ["/api/fleet", { action: "stop", id: "herdr-1" }],
      ["/api/subagents", { action: "stop", id: "subagent-1" }],
      ["/api/agent/s1", { type: "abort" }],
    ]);
  } finally {
    stub.restore();
  }
});

test("停不掉时不假装成功：Host 回 ok:false 就是 false", async () => {
  const stub = stubFetch([{ status: 200, body: { ok: false } }]);
  try {
    assert.equal(await stopCollabAgent({ id: "herdr-2", seat: "fleet" }, "s1"), false);
  } finally {
    stub.restore();
  }
});

test("dispatch 指令带黑板定位与下一步动作", () => {
  const message = buildDispatchMessage(entry);
  assert.match(message, /#7 \[task\] 把同步路径重构成批量写入/);
  assert.match(message, /refs=src\/sync\/a\.ts,src\/sync\/b\.ts/);
  assert.match(message, /board post/);
  assert.match(message, /spawn_agent/);
  /**
   * 主 Agent 必须知道有哪几个席位、各自带什么能力、怎么把活交给它们。
   *
   * 能力是**配置**（lib/collab/team.ts 的工卡），装没装由 installed-caps 单独报；
   * 派发文案带上它，Director 才说得清「这块该给谁」。
   */
  assert.match(message, /Coder（实现 · 改造 · skill ts-refactor\/git-flow · MCP filesystem）/);
  assert.match(message, /#7 \[task\]/);
  assert.match(message, /assign:<coder\|ui\|qa\|ops>/);
});

/**
 * 文件边界必须写进派发文案本身。
 *
 * 这条不是文风问题：多路派活共享同一个 checkout，边界含糊时两个 worker 会改到
 * 同一批文件，冲突只能靠人工回滚。所以「改动范围：」被要求成正文首行的固定前缀，
 * 而不是一句劝告。
 */
test("派活正文强制带「改动范围：」前缀", () => {
  const message = buildDispatchMessage(entry);
  assert.match(message, /派活正文首行必须是「改动范围：/, "没有边界要求就等于鼓励撞车");
});

/**
 * 席位清单 = 员工的工卡：四个席位各自固定带哪些 skill/MCP。
 *
 * 中途有一版把它们清空，理由是「机器上装没装没人知道，写了等于骗人」。但空数组
 * 同样骗人：面板渲染「可以接入」而任务书里写着「skill 无」，席位上工只会回一句
 * 没有那个工具。配置归配置，装没装由 installed-caps 单独报。
 */
test("seatRoster 覆盖四个席位，并带上各自的固定能力", () => {
  const roster = seatRoster();
  for (const name of ["Coder", "UI", "QA", "Ops"]) assert.ok(roster.includes(name + "（"), name);
  assert.match(roster, /QA（回归 · 闸门 · skill playwright · MCP github\/sentry）/);
  assert.match(roster, /Ops（发布 · 运维 · skill git-flow · MCP github\/postgres）/);
});

test("一句话提问走轻量回答：不带席位清单、不要求拆解", () => {
  const message = buildDispatchMessage({
    ...entry,
    kind: "question",
    text: "右侧的 ui 动效起来了吗？简答",
    refs: undefined,
  });
  assert.match(message, /直接回答/);
  assert.match(message, /不要拆解任务、不要 spawn_agent/);
  /* 不再要求回帖：Host 会镜像，模型再回一帖就是同一条回答出现两遍。 */
  assert.ok(!/用 board post 回一条 answer/.test(message), "不该再要求手工回帖");
  assert.ok(!message.includes("默认席位"), "轻量回答不该塞席位清单");
  assert.ok(!message.includes("assign:<coder"), "轻量回答不该塞分派协议");
});

test("正文里放行改代码时不再冻结手脚：换成允许落地的要求", () => {
  const message = buildDispatchMessage({ ...entry, kind: "note", text: "帮我修复", refs: undefined });
  assert.ok(!message.includes("不要 spawn_agent"), "人已放行，不该再禁 spawn_agent");
  assert.match(message, /允许改代码/);
  assert.match(message, /直接动手/);
  assert.ok(!/用 board post 回一条 answer/.test(message), "放行分支也不该要求手工回帖");
});

test("没有放行词的短消息仍然只许回答", () => {
  assert.equal(allowsWork({ ...entry, text: "动效起来了吗？简答" }), false);
  assert.equal(allowsWork({ ...entry, text: "允许改代码" }), true);
  assert.equal(allowsWork({ ...entry, text: "帮我落实" }), true);
});

test("图随消息送达时说「已直接给出、不必 read」，说不清就是模型答看不到的根因", () => {
  const withImages: BoardEntry = {
    ...entry,
    attachments: [
      { kind: "image", path: ".pi/attachments/a.jpg", name: "a.jpg", size: 1 },
      { kind: "image", path: ".pi/attachments/b.jpg", name: "b.jpg", size: 1 },
    ],
  };
  const delivered = buildDispatchMessage(withImages, 2);
  assert.match(delivered, /其中 2 张图已随本条消息直接给出/);
  assert.ok(!delivered.includes("本轮消息本身不含图片"));
  /* 一张都没送到（取字节失败）时必须老实要求 read，不能让模型以为能看见。 */
  const missing = buildDispatchMessage(withImages, 0);
  assert.match(missing, /图片未能随消息带过来，必须先 read/);
});

test("没有 refs 时不写空 refs 段", () => {
  assert.ok(!buildDispatchMessage({ ...entry, refs: undefined }).includes("refs="));
});

test("热会话：一次 prompt 就返回，不会再补 follow_up", async () => {
  const stub = stubFetch([{ status: 200, body: { success: true } }]);
  try {
    const started = Date.now();
    const mode = await dispatchBoardEntry("s1", entry);
    assert.equal(mode, "prompt");
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0]!.url, "/api/agent/s1");
    assert.equal((stub.calls[0]!.body as { type: string }).type, "prompt");
    assert.ok(Date.now() - started < 1_000, "热路径不该等模型");
  } finally {
    stub.restore();
  }
});

test("主 Agent 正在跑：退成 follow_up 排队，不丢消息", async () => {
  const stub = stubFetch([
    { status: 500, body: { error: "Session is streaming" } },
    { status: 200, body: { success: true } },
  ]);
  try {
    const mode = await dispatchBoardEntry("s1", entry);
    assert.equal(mode, "follow_up");
    assert.equal(stub.calls.length, 2);
    assert.equal((stub.calls[1]!.body as { type: string }).type, "follow_up");
  } finally {
    stub.restore();
  }
});

test("未信任（409）：给出人话提示而不再重试", async () => {
  const stub = stubFetch([{ status: 409, body: { needsTrust: true } }]);
  try {
    await assert.rejects(() => dispatchBoardEntry("s1", entry), /先去「单 Agent」发一条消息完成信任/);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("超时：有限等待后报超时，不会永远挂住 UI", async () => {
  const stub = stubFetch(["hang"]);
  try {
    await assert.rejects(() => dispatchBoardEntry("s1", entry, 30), /唤醒超时/);
  } finally {
    stub.restore();
  }
});

test("预热去重：同一会话并发只 ensure 一次", async () => {
  const stub = stubFetch([{ status: 200, body: { warmed: true } }]);
  try {
    const results = await Promise.all([warmSession("s-dup"), warmSession("s-dup"), warmSession("s-dup")]);
    assert.deepEqual(results, ["warm", "warm", "warm"]);
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("预热：200 = warm，409 = needs-trust", async () => {
  const ok = stubFetch([{ status: 200, body: { warmed: true } }]);
  try {
    assert.equal(await warmSession("s1"), "warm");
    assert.equal(ok.calls[0]!.url, "/api/agent/s1/warm");
  } finally {
    ok.restore();
  }
  const gated = stubFetch([{ status: 409, body: { needsTrust: true } }]);
  try {
    assert.equal(await warmSession("s1"), "needs-trust");
  } finally {
    gated.restore();
  }
});

test("@席位：短 note 也走派活模板，不退化成「人问了一句」", () => {
  const msg = buildDispatchMessage(
    {
      ...entry,
      seq: 11,
      kind: "note",
      text: "@UI 你ui相关的技能对现在协作的ui提出问题",
      refs: ["assign:ui"],
    },
    0,
    "act",
  );
  assert.ok(msg.includes("派活"), msg);
  assert.ok(!msg.includes("人问了一句"), msg);
});

test("没点名的短 note 仍然按轻量问答回答（守住旧行为）", () => {
  const msg = buildDispatchMessage(
    { ...entry, seq: 12, kind: "note", text: "动效起来了吗", refs: [] },
    0,
    "ask",
  );
  assert.ok(msg.includes("人问了一句"), msg);
});
