import test from "node:test";
import assert from "node:assert/strict";

import { summarizeToolInput, toT3TimelineRows } from "./adapter.ts";
import { toolIcon } from "./tool-icons.ts";
import { findRowMatches } from "./search.ts";
import type { TranscriptTurnView } from "../../components/Transcript.tsx";

/**
 * 适配层是纯函数，所以测试就该钉「形状」而不是「样子」：一行是 user 还是 work、
 * 顺序对不对、失败的工具有没有标 failed。这些一错，T3 那边搬过来的行组件就是
 * 拿错数据渲染 —— 看起来只是「颜色不对」，查起来是数据层。
 */

const user = (over: Partial<TranscriptTurnView> = {}): TranscriptTurnView => ({
  role: "user",
  text: "你好",
  images: [],
  blocks: [],
  messageIndex: 0,
  timestamp: 1_700_000_000_000,
  ...over,
});

const assistant = (blocks: TranscriptTurnView["blocks"], over: Partial<TranscriptTurnView> = {}) =>
  ({
    role: "assistant",
    text: "",
    images: [],
    blocks,
    messageIndex: 1,
    timestamp: 1_700_000_001_000,
    ...over,
  }) satisfies TranscriptTurnView;

test("user 轮次就是一行，systemNote 与图片都带着", () => {
  const rows = toT3TimelineRows([
    user({ text: "跑一下测试", images: ["data:image/png;base64,AA"], systemNote: true }),
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    kind: "user",
    id: "user:0",
    createdAt: 1_700_000_000_000,
    text: "跑一下测试",
    images: ["data:image/png;base64,AA"],
    messageIndex: 0,
    systemNote: true,
  });
});

test("思考 + 工具合成一条 work 行，正文单独成行", () => {
  const rows = toT3TimelineRows([
    assistant([
      { kind: "thinking", text: "先看看文件" },
      {
        kind: "tool",
        name: "bash",
        input: { command: "npm test" },
        toolCallId: "call-1",
        result: { role: "toolResult", toolCallId: "call-1", content: [], durationMs: 2400 },
      },
      { kind: "text", text: "  测试通过  " },
    ]),
  ]);

  assert.equal(rows.length, 2);
  const [work, text] = rows as [Extract<(typeof rows)[number], { kind: "work" }>, { text: string }];
  assert.equal(work.kind, "work");
  assert.equal(work.entries.length, 2);
  assert.deepEqual(
    work.entries.map((entry) => [entry.kind, entry.label, entry.status, entry.durationMs]),
    [
      ["thought", undefined, undefined, undefined],
      ["tool", "bash", "done", 2400],
    ],
  );
  assert.equal(work.entries[1]!.detail, "npm test");
  assert.equal(text.text, "测试通过", "正文要 trim");
});

test("正文前后的工具各自成组，不会把正文埋进折叠区", () => {
  const rows = toT3TimelineRows([
    assistant([
      { kind: "tool", name: "read", input: { path: "/a.ts" }, toolCallId: "c1" },
      { kind: "text", text: "先读一下" },
      { kind: "tool", name: "edit", input: { path: "/a.ts" }, toolCallId: "c2" },
    ]),
  ]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["work", "assistant", "work"],
  );
});

test("没有结果的工具是 running，报错的是 failed", () => {
  const rows = toT3TimelineRows([
    assistant([
      { kind: "tool", name: "bash", input: { command: "ls" }, toolCallId: "c1" },
      {
        kind: "tool",
        name: "bash",
        input: { command: "false" },
        toolCallId: "c2",
        result: { role: "toolResult", toolCallId: "c2", content: [], isError: true },
      },
    ]),
  ]);
  const work = rows[0];
  assert.ok(work && work.kind === "work");
  assert.deepEqual(
    work.entries.map((entry) => entry.status),
    ["running", "failed"],
  );
});

test("图片块把前面攒的工具切下来，自己挂进 assistant 行", () => {
  const rows = toT3TimelineRows([
    assistant([
      { kind: "tool", name: "image", input: {}, toolCallId: "c1" },
      { kind: "image", src: "data:image/png;base64,BB" },
    ]),
  ]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["work", "assistant"],
  );
  const last = rows.at(-1);
  assert.ok(last && last.kind === "assistant");
  assert.deepEqual(last.images, ["data:image/png;base64,BB"]);
});

test("工具行带上展开体：入参 JSON 与输出正文", () => {
  const rows = toT3TimelineRows([
    assistant([
      {
        kind: "tool",
        name: "bash",
        input: { command: "npm test" },
        toolCallId: "c1",
        result: {
          role: "toolResult",
          toolCallId: "c1",
          content: [{ type: "text", text: "所有测试通过" }],
        },
      },
    ]),
  ]);
  const work = rows[0];
  assert.ok(work && work.kind === "work");
  const entry = work.entries[0]!;
  assert.equal(entry.status, "done");
  assert.match(entry.input ?? "", /"command": "npm test"/);
  assert.equal(entry.output, "所有测试通过");
});

test("思考段保留全文，摘要只用来占一行", () => {
  const long = "很长的一段思考。".repeat(40);
  const rows = toT3TimelineRows([assistant([{ kind: "thinking", text: long }])]);
  const work = rows[0];
  assert.ok(work && work.kind === "work");
  const entry = work.entries[0]!;
  assert.ok((entry.detail ?? "").length <= 140, "摘要要限长");
  assert.equal(entry.text?.startsWith("很长的一段思考。"), true);
  assert.ok((entry.text ?? "").length > 140, "展开体是全文");
});

test("工具输出为空时不留空展开体", () => {
  const rows = toT3TimelineRows([
    assistant([
      {
        kind: "tool",
        name: "bash",
        input: {},
        toolCallId: "c1",
        result: { role: "toolResult", toolCallId: "c1", content: [] },
      },
    ]),
  ]);
  const work = rows[0];
  assert.ok(work && work.kind === "work");
  assert.equal(work.entries[0]!.output, undefined);
  assert.equal(work.entries[0]!.input, undefined, "空入参不该写成 {}");
});

test("命令类工具额外留下原始命令行，展开体里显示的是它而不是 JSON", () => {
  const rows = toT3TimelineRows([
    assistant([
      { kind: "tool", name: "bash", input: { command: "npm test" }, toolCallId: "c1" },
    ]),
  ]);
  const work = rows[0];
  assert.ok(work && work.kind === "work");
  const entry = work.entries[0]!;
  assert.equal(entry.command, "npm test");
  assert.match(entry.input ?? "", /"command"/, "JSON 仍然保留，供非命令展示用");
});

test("工具名能归到图标族，归不进去的退回扳手", () => {
  // 同族同图标；未知工具退回扳手（不许瞎猜成文件类）。
  assert.equal(toolIcon("bash"), toolIcon("shell"));
  assert.equal(toolIcon("read_file"), toolIcon("read"));
  assert.equal(toolIcon("WebSearch"), toolIcon("websearch"));
  assert.equal(toolIcon("totally_unknown_tool"), toolIcon(undefined));
  assert.notEqual(toolIcon("bash"), toolIcon("read"));
});

test("工具摘要优先取 command，并压成一行、限长", () => {
  assert.equal(summarizeToolInput({ command: "npm  run\n test" }), "npm run test");
  assert.equal(summarizeToolInput({ path: "/x/y.ts" }), "/x/y.ts");
  assert.equal(summarizeToolInput({ other: 1 }), undefined);
  assert.equal(summarizeToolInput("nope"), undefined);
  const long = summarizeToolInput({ command: "x".repeat(400) });
  assert.equal(long?.length, 140);
  assert.ok(long?.endsWith("…"));
});

test("没有时间戳的老数据不会写出 createdAt", () => {
  const rows = toT3TimelineRows([user({ timestamp: undefined })]);
  assert.equal("createdAt" in rows[0]!, false);
});

test("查找只搜看得见的字：命中行 id，不搜 JSON 与输出全文", () => {
  const rows = toT3TimelineRows([
    user({ text: "把时间线骨架搬过来" }),
    assistant([
      {
        kind: "tool",
        name: "bash",
        input: { command: "npm test" },
        toolCallId: "c1",
        result: {
          role: "toolResult",
          toolCallId: "c1",
          content: [{ type: "text", text: "output-only-marker 通过" }],
        },
      },
      { kind: "text", text: "骨架是三类行" },
    ]),
  ]);
  // 正文命中：
  assert.deepEqual(findRowMatches(rows, "骨架"), ["user:0", "1:text:1"]);
  // 工具行的 label/detail 命中（用户/助手正文里没有 bash）：
  assert.deepEqual(findRowMatches(rows, "bash"), ["1:work:c1"]);
  // 命令本身在行里（detail），所以算命中；但工具输出全文不搜，否则一次 grep 就刷满命中数。
  assert.deepEqual(findRowMatches(rows, "npm test"), ["1:work:c1"]);
  assert.deepEqual(findRowMatches(rows, "output-only-marker"), []);
  // 空查询不返回「全部命中」，否则一打开查找条就显示 999/999。
  assert.deepEqual(findRowMatches(rows, "   "), []);
});

test("编辑类工具带上前后文本，展开体可以画 diff", () => {
  const rows = toT3TimelineRows([
    assistant([
      {
        kind: "tool",
        name: "edit",
        input: { path: "/a.ts", oldString: "const a = 1;", newString: "const a = 2;" },
        toolCallId: "c1",
      },
    ]),
  ]);
  const work = rows[0];
  assert.ok(work && work.kind === "work");
  assert.deepEqual(work.entries[0]!.edit, { oldText: "const a = 1;", newText: "const a = 2;" });
});
