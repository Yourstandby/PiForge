import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8");

test("排队的立即发送：乐观出队、失败回拉宿主队列并把错误抛回界面", () => {
  const start = source.indexOf("const handleExpediteFollowUp");
  const block = source.slice(start, start + 2600);
  assert.match(block, /type: "expedite_follow_up"/);
  assert.match(block, /expectedRevision: previous\.revision/);
  assert.match(block, /followUpQueueBusy/);
  assert.match(block, /await resyncFollowUpQueue\(sid, previous\)/);
  assert.match(block, /acceptFollowUpQueue\(snapshot\)/);
  assert.match(block, /throw error/);
});

// P2: the setMessages updater must stay pure. React StrictMode double-invokes
// updaters during render, and a nested setCanExecutePlan inside the updater is
// both a side effect in a pure function and a nested setState during render.
test("streaming append uses a pure setMessages updater (no nested setState)", () => {
  assert.match(source, /setMessages\(\(prev\) => \[\.\.\.prev,/);
  // No block-bodied messages updater may remain in the file:
  assert.doesNotMatch(source, /setMessages\(\(prev\) => \{/);
});

test("plan-mode setCanExecutePlan runs outside the messages updater", () => {
  // The plan check sits in its own block after the pure setMessages call.
  const planBlock = source.slice(source.indexOf('setEntryIds('));
  assert.match(planBlock, /if \(agentModeRef\.current === "plan"\) \{/);
  assert.match(planBlock, /if \(text\.trim\(\)\) setCanExecutePlan\(true\);/);
});

// P2: streaming appends update messages AND entryIds so the two arrays stay
// parallel (MessageList keys/fork/navigate rely on entryIds[idx] being the
// session entry id; new slots are undefined until the next reload fills them).
test("streaming append keeps entryIds parallel with messages", () => {
  assert.match(source, /setEntryIds\(\(prev\) => \[\.\.\.prev,/);
});

test("canonical user events merge into the existing bubble, never append a second", () => {
  const block = source.slice(
    source.indexOf('event.type === "message_end" && event.message.role === "user"'),
    source.indexOf("result.agentRunning !== undefined")
  );
  // 回显一律交给 planner：id → 文本+时间兜底，命中即原地替换。
  assert.match(block, /result\.appendMessages = undefined;/);
  assert.match(block, /planCanonicalUserMessage\(messagesRef\.current, canonical, echoId\)/);
  assert.match(block, /if \(plan\.appended\) setEntryIds\(\(prev\) => \[\.\.\.prev, undefined/);
  // 三层凭据缺一不可：Host 带回的 id、队列文本、落盘兜底。
  assert.match(block, /canonical\.clientMessageId/);
  assert.match(block, /matchPendingUserEcho\(/);
});

// 上一轮那张计划卡只能活在「它自己那一轮」：livePlan 靠 agent_start 清零，
// 而从发送到 agent_start 抵达有 Host 往返延迟，期间它会冒充本轮进度挂在输入框
// 上方（转录里的冻结卡同时被抑制），看起来就是卡片跟着流式漂了一下。
test("新提示词一发出就清掉上一轮的 livePlan", () => {
  const block = source.slice(
    source.indexOf("const handlePendingPromptQueued"),
    source.indexOf("const handlePendingPromptFailed")
  );
  assert.match(block, /setLivePlan\(null\);/);
});

// 队列快照必须把仍在 pending 的乐观气泡认领成 queued，不能被事件先后顺序卡住。
test("queue snapshot reconciles through the pure helper", () => {
  const block = source.slice(
    source.indexOf("const acceptFollowUpQueue"),
    source.indexOf("const handlePendingSteerQueued")
  );
  assert.match(block, /snapshot\.sessionId !== followUpQueueSidRef\.current/);
  assert.match(block, /reconcileFollowUpQueue\(messagesRef\.current, snapshot\)/);
  assert.match(block, /result\.claimedIds/);
  assert.ok(!block.includes("awaiting.has(id)"), "不再依赖 pendingPromptsRef 的登记先后");
  assert.match(block, /pendingPromptsRef\.current = pendingPromptsRef\.current\.filter/);
});

// 排队消息被宿主派发时必须立刻补一条「你」的占位气泡：只靠 message_end 回显的话，
// 回显迟到或被 agent_end 的读盘重载覆盖，消息就「发了但不显示」。
test("dispatched queued message gets a user bubble before its echo", () => {
  const block = source.slice(
    source.indexOf("const handleFollowUpDispatched"),
    source.indexOf("const handlePendingSteerFailed")
  );
  assert.match(block, /role: "user"/);
  assert.match(block, /clientMessageId: id/);
  assert.match(block, /addPendingUserEcho\(pendingPromptsRef\.current/);
  assert.ok(source.includes('event.type === "follow_up_dispatched"'), "事件要接进 applyAgentEventNow");
  assert.ok(source.includes("handleFollowUpDispatched,"), "hook 依赖要补上");
});

test("派发时把被 abort 竞态标成 failed 的气泡恢复成 pending", () => {
  const block = source.slice(
    source.indexOf("const handleFollowUpDispatched"),
    source.indexOf("const handlePendingSteerFailed")
  );
  assert.match(block, /existingState === "queued" \|\| existingState === "failed"/);
});

test("transcript reload prunes expired echoes instead of dropping in-flight sends", () => {
  const block = source.slice(
    source.indexOf("const loadSession = useCallback"),
    source.indexOf("const handleExtensionUiRespond")
  );
  const loadIdx = block.indexOf("loadSessionFromApi");
  assert.ok(loadIdx >= 0, "expected transcript load");
  // 新会话首发就会触发一次重载：这里清空 = 回显被当成新消息追加成两条「你」。
  const promptsIdx = block.indexOf("pendingPromptsRef.current = prunePendingUserEchoes(");
  const steersIdx = block.indexOf("pendingSteersRef.current = prunePendingUserEchoes(");
  assert.ok(promptsIdx >= 0 && promptsIdx < loadIdx);
  assert.ok(steersIdx >= 0 && steersIdx < loadIdx);
  assert.doesNotMatch(block, /pendingPromptsRef\.current = \[\];/);
  assert.doesNotMatch(block, /pendingSteersRef\.current = \[\];/);
});
