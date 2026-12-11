import test from "node:test";
import assert from "node:assert/strict";
import {
  forgetSessionActivity,
  getSessionActivity,
  recordSessionActivity,
  resetSessionActivityForTest,
} from "./session-activity.ts";

test("流式输出期间刷新 updatedAt：长回答不能被判成幽灵 Working", async () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", { type: "message_end", turn: 1, message: { role: "assistant" } });
  const first = getSessionActivity()[0]!;
  assert.equal(first.status, "thinking");

  // 一秒之内不重复推送（噪音与一次工具事件同级），但一秒之后必须推进时间戳。
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  recordSessionActivity("s1", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "按不计入落地，两个 commit" }] },
  });
  assert.equal(getSessionActivity()[0]!.streaming, "按不计入落地，两个 commit", "进行中气泡要有末尾正文");
  const second = getSessionActivity()[0]!;
  assert.ok(second.updatedAt >= first.updatedAt, "updatedAt 只能往前走");
  assert.notEqual(second.updatedAt, first.updatedAt, "流式输出必须刷新心跳");
  assert.equal(second.status, "thinking");

  recordSessionActivity("s1", { type: "agent_end" });
  assert.equal(getSessionActivity()[0]!.status, "idle");
});

test("主 Agent 的工具与思考进活动快照，agent_end 回到 idle", () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  let snapshot = getSessionActivity();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0]!.sessionId, "s1");
  assert.equal(snapshot[0]!.status, "working");
  assert.equal(snapshot[0]!.toolCalls[0]!.detail, "npm test");

  recordSessionActivity("s1", {
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "bash",
    result: "all green",
    isError: false,
  });
  snapshot = getSessionActivity();
  assert.equal(snapshot[0]!.toolCalls[0]!.status, "ok");
  assert.equal(snapshot[0]!.toolCalls[0]!.result, "all green");
  assert.equal(snapshot[0]!.status, "thinking");

  recordSessionActivity("s1", {
    type: "message_end",
    message: { content: [{ type: "thinking", thinking: "先读代码再改" }] },
  });
  snapshot = getSessionActivity();
  assert.equal(snapshot[0]!.thoughts[0]!.thinking, "先读代码再改");

  recordSessionActivity("s1", { type: "agent_end" });
  assert.equal(getSessionActivity()[0]!.status, "idle");
});

test("思考项带 ms：起点是本轮第一次开口，不是上一次活动", async () => {
  /*
   * 真实来路（人报的 bug）：流水里工具行都写「12.3 s」，思考行只写 tokens 与费用，
   * 一抬头时间就断一次 —— 读起来像"时间不是连续的"。现在思考行也带时长。
   * 起点必须取本轮第一次出现流式内容的时刻：拿上一次工具结束当起点，会把等工具的
   * 墙钟时间也算进来（8 秒的思考写成 90 秒）。
   */
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: "先看下这个文件" }] },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  recordSessionActivity("s1", {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "thinking", thinking: "先读代码再改" }] },
  });
  const thought = getSessionActivity()[0]!.thoughts.at(-1)!;
  assert.ok(typeof thought.ms === "number", "思考项必须带 ms");
  assert.ok(thought.ms! >= 50 && thought.ms! < 5_000, "时长要是本轮的，不是从进程启动算起：" + thought.ms);
});

test("agent_end 把没回包的工具结掉：不能永远转圈，也不能假装成功", () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "git add -A" },
  });
  recordSessionActivity("s1", { type: "agent_end" });

  const call = getSessionActivity()[0]!.toolCalls[0]!;
  assert.notEqual(call.status, "running", "会话结束后还挂着 running，面板就一直显示 Working");
  assert.equal(call.status, "error", "没有结果就是没有结果，不许记成 ok");
  assert.ok(call.result, "要留下「为什么没有结果」，否则人只能看到一次静默失败");
  assert.notEqual(call.endedAt, null);
});

test("有界：工具只留最近 24 条，会话销毁后不留幽灵", () => {
  resetSessionActivityForTest();
  for (let index = 0; index < 30; index += 1) {
    recordSessionActivity("s1", {
      type: "tool_execution_start",
      toolCallId: "t" + index,
      toolName: "read",
      args: { path: "src/file-" + index + ".ts" },
    });
  }
  const snapshot = getSessionActivity();
  assert.equal(snapshot[0]!.toolCalls.length, 24);
  assert.equal(snapshot[0]!.toolCalls[23]!.detail, "src/file-29.ts");

  forgetSessionActivity("s1");
  assert.deepEqual(getSessionActivity(), []);
});

test("主 Agent 的用量随思考一起留下（否则面板上的计费永远是空的）", () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "message_end",
    message: {
      content: [{ type: "thinking", thinking: "先读代码" }],
      usage: { input: 1200, cacheRead: 300, output: 80, cost: { total: 0.042 } },
    },
  });
  const thought = getSessionActivity()[0]!.thoughts[0]!;
  assert.ok(thought.usage, "主 Agent 这一轮的 usage 没有被记下来");
  assert.equal(thought.usage!.input, 1200);
  assert.equal(thought.usage!.cacheRead, 300);
  assert.equal(thought.usage!.output, 80);
  assert.ok(Math.abs((thought.usage!.cost ?? 0) - 0.042) < 1e-9);
});

test("没有思考文本但有用量时也要留一条（纯工具轮次同样花钱）", () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "message_end",
    message: { content: [], usage: { input: 500, cacheRead: 0, output: 20, cost: { total: 0.01 } } },
  });
  const thoughts = getSessionActivity()[0]!.thoughts;
  assert.equal(thoughts.length, 1, "有账就该留痕，不能因为没正文就整条丢掉");
  assert.equal(thoughts[0]!.usage!.input, 500);
});

test("message_end 把终稿留在 settledText：气泡撤了，正文不跟着消失", () => {
  resetSessionActivityForTest();
  const body = "前半段结论\n" + "长".repeat(4_400);
  recordSessionActivity("s1", {
    type: "message_update",
    message: { role: "assistant", content: [{ type: "text", text: body }] },
  });
  const live = getSessionActivity()[0]!;
  /* 进行中气泡只带末尾一段，而且从换行处下刀：切出「入检查…」这种缺字半句就是 bug。 */
  assert.ok((live.streaming ?? "").length <= 4_000, "进行中气泡的正文有界");
  assert.equal(live.streaming, "长".repeat(4_000), "从换行处切，不从字中间切出缺字半句");

  recordSessionActivity("s1", {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: body }] },
  });
  const settled = getSessionActivity()[0]!;
  assert.equal(settled.streaming, undefined, "气泡必须撤掉，否则和正式条目重复");
  assert.equal(settled.settledText?.text, live.streaming, "终稿与流式同一窗口：落定那一刻正文不跳");
});

test("settledText 只收 assistant 正文：人的提问不能被存成主 Agent 的回答", () => {
  resetSessionActivityForTest();
  recordSessionActivity("s1", {
    type: "message_end",
    message: { role: "user", content: [{ type: "text", text: "这个是什么? 简答" }] },
  });
  assert.equal(getSessionActivity()[0]!.settledText, undefined);
});
