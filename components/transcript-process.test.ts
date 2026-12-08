import test from "node:test";
import assert from "node:assert/strict";
import {
  groupProcessBlocks,
  pickFinalTextIndex,
  isThinkingLive,
  isToolsExecuting,
  lastBlockIsText,
  pendingToolCount,
} from "./transcript-process.ts";

const thinking = (text: string) => ({ kind: "thinking" as const, thinking: { text } });
const tool = (name: string) => ({
  kind: "tool" as const,
  tool: { block: { kind: "tool" as const, name, input: {} } },
});

test("思考与其后的工具归到同一组", () => {
  const groups = groupProcessBlocks([thinking("A"), tool("read"), tool("grep")]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].thinking?.text, "A");
  assert.deepEqual(
    groups[0].tools.map((t) => t.block.name),
    ["read", "grep"],
  );
});

test("第二段思考开启新组，工具不再串到上一组", () => {
  const groups = groupProcessBlocks([
    thinking("A"),
    tool("read"),
    thinking("B"),
    tool("edit"),
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].tools.map((t) => t.block.name), ["read"]);
  assert.equal(groups[1].thinking?.text, "B");
  assert.deepEqual(groups[1].tools.map((t) => t.block.name), ["edit"]);
});

test("没有前置思考的工具自成一组（老会话 / 直接开调）", () => {
  const groups = groupProcessBlocks([tool("bash"), tool("ls"), thinking("C"), tool("write")]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].thinking, undefined);
  assert.deepEqual(groups[0].tools.map((t) => t.block.name), ["bash", "ls"]);
  assert.equal(groups[1].thinking?.text, "C");
  assert.deepEqual(groups[1].tools.map((t) => t.block.name), ["write"]);
});

test("只有思考、没有工具时也保留该组", () => {
  const groups = groupProcessBlocks([thinking("A"), thinking("B")]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((g) => g.tools.length), [0, 0]);
});

test("总结不再被折成「推导过程」：过程在别的消息里，本条只有文字", () => {
  // 复现线上 bug：pi 把工具调用单独存一条，最后一条消息只有文字，前面没有过程；
  // 只看本条就会把整段总结判成中间叙述，收进「推导过程 · 1 段」里 —— 总结消失。
  const blocks = [{ kind: "text" }, { kind: "text" }];
  assert.equal(
    pickFinalTextIndex(blocks, { isRoundFinalText: true, hasProcess: true }),
    1,
  );
});

test("本条不是整轮最后一段文字 → 一定是推导过程", () => {
  const blocks = [{ kind: "text" }, { kind: "tool" }];
  assert.equal(pickFinalTextIndex(blocks, { isRoundFinalText: false, hasProcess: true }), -1);
});

test("整轮没有任何过程（纯文字回答）→ 不走最终回复分支", () => {
  assert.equal(
    pickFinalTextIndex([{ kind: "text" }], { isRoundFinalText: true, hasProcess: false }),
    -1,
  );
});

test("流式中途文字后面又跟上工具 → 不算结论", () => {
  const blocks = [{ kind: "text" }, { kind: "tool" }];
  assert.equal(
    pickFinalTextIndex(blocks, { isRoundFinalText: true, hasProcess: true, live: true }),
    -1,
  );
  // 结算后它确实是整轮最后一段话：宁可显示成结论，也不能藏起来。
  assert.equal(
    pickFinalTextIndex(blocks, { isRoundFinalText: true, hasProcess: true, live: false }),
    0,
  );
});

test("空输入不产生分组", () => {
  assert.deepEqual(groupProcessBlocks([]), []);
});
test("思考后面已经挂了工具调用 → 不再显示「思考中」", () => {
  // 复现：pi 把「思考 + 工具调用」存成同一条消息，message_end 之后工具还在跑，
  // live 依旧 true，但思考早就结束了 —— 标题不能一直转圈。
  assert.equal(
    isThinkingLive({
      live: true,
      finalStarted: false,
      trailingText: false,
      hasLaterGroup: false,
      hasTools: true,
    }),
    false,
  );
});

test("还在流的最后一段思考才是「思考中」", () => {
  assert.equal(
    isThinkingLive({
      live: true,
      finalStarted: false,
      trailingText: false,
      hasLaterGroup: false,
      hasTools: false,
    }),
    true,
  );
});

test("后续还有过程组 / 正文已接管 / 已开始最终回复 / 会话已结束 都不算思考中", () => {
  const base = { live: true, finalStarted: false, trailingText: false, hasLaterGroup: false, hasTools: false };
  assert.equal(isThinkingLive({ ...base, hasLaterGroup: true }), false);
  assert.equal(isThinkingLive({ ...base, trailingText: true }), false);
  assert.equal(isThinkingLive({ ...base, finalStarted: true }), false);
  assert.equal(isThinkingLive({ ...base, live: false }), false);
});

test("pendingToolCount 只数还没拿到结果的调用", () => {
  const items = [
    { block: { kind: "tool" as const, name: "a", input: {}, result: { ok: true } } },
    { block: { kind: "tool" as const, name: "b", input: {} } },
    { block: { kind: "tool" as const, name: "c", input: {} } },
  ];
  assert.equal(pendingToolCount(items), 2);
  assert.equal(pendingToolCount([]), 0);
});

test("工具全部出结果后即便会话还在跑，也不再显示「正在执行」", () => {
  // 复现：模型先 message_end 再执行工具；结果落库后模型还在往下写，
  // live 仍为 true，标题却该立刻停转、改成「已执行 N 个操作」。
  const done: readonly { block: { kind: "tool"; name: string; input: object; result?: unknown } }[] = [
    { block: { kind: "tool", name: "bash", input: {}, result: { ok: true } } },
  ];
  assert.equal(isToolsExecuting(true, pendingToolCount(done)), false);
  const running: readonly { block: { kind: "tool"; name: string; input: object; result?: unknown } }[] = [
    { block: { kind: "tool", name: "bash", input: {} } },
  ];
  assert.equal(isToolsExecuting(true, pendingToolCount(running)), true);
  // 会话已经结束：哪怕结果还没补上也不能一直转圈。
  assert.equal(isToolsExecuting(false, pendingToolCount(running)), false);
});

test("lastBlockIsText：最后一个块是文字才算正文接管", () => {
  assert.equal(lastBlockIsText([{ kind: "thinking" }, { kind: "text" }]), true);
  assert.equal(lastBlockIsText([{ kind: "text" }, { kind: "tool" }]), false);
  assert.equal(lastBlockIsText([]), false);
});
