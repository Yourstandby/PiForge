import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./use-session-commands.ts", import.meta.url), "utf8");

test("handleSend reuses an assigned session id even while the render is still new", () => {
  const block = source.slice(
    source.indexOf("const handleSend"),
    source.indexOf("const handleAgentModeChange")
  );
  assert.match(block, /resolveSessionCommandTarget\(\{\s*sessionId: sessionIdRef\.current,/);
  assert.match(block, /sendAgentCommand\(commandTarget\.sessionId,/);
});

test("handleSend acquires a synchronous dispatch gate before starting a request", () => {
  const block = source.slice(
    source.indexOf("const handleSend"),
    source.indexOf("const handleAgentModeChange")
  );
  const gateIdx = block.indexOf("tryStartPromptDispatch(promptDispatchStateRef.current)");
  const requestIdx = block.indexOf('ensureTrustThenFetch(');
  assert.ok(gateIdx >= 0, "expected prompt dispatch gate");
  assert.ok(requestIdx > gateIdx, "gate must be acquired before the new-session request");
  assert.match(block, /finishPromptDispatch\(promptDispatchStateRef\.current\)/);
});

// 「宿主只回了 queued、没带队列快照」= 冷启动窗口的投递回执。那时撤掉气泡
// 就是让这条消息在界面上凭空消失（气泡没了、队列条也不来）。撤气泡只准发生在
// 拿到快照的分支里。
test("queued without a queue snapshot keeps the bubble (message must not vanish)", () => {
  const start = source.indexOf("if (result?.queued)");
  assert.ok(start >= 0, "expected the queued branch");
  const block = source.slice(start, source.indexOf("} catch (e) {", start));
  const guardIdx = block.indexOf("if (result.followUpQueue) {");
  const filterIdx = block.indexOf("setMessages(");
  assert.ok(guardIdx >= 0, "bubble removal must be gated by a real snapshot");
  assert.ok(filterIdx > guardIdx, "setMessages must sit inside the snapshot branch");
  assert.ok(block.includes("onFollowUpQueueSnapshot(result.followUpQueue)"));
});

// 反面：快照真的回来了，前端要按 clientMessageId 认领并撤掉那条气泡。
test("队列快照带回自己的 clientMessageId 时，乐观气泡按 id 撤掉", () => {
  const hookSource = readFileSync(new URL("../useAgentSession.ts", import.meta.url), "utf8");
  const start = hookSource.indexOf("const acceptFollowUpQueue");
  const block = hookSource.slice(start, hookSource.indexOf("const handlePendingSteerQueued"));
  assert.match(block, /item.clientMessageId/);
  assert.ok(block.includes("claimIds.includes(id)"), "气泡撤除必须按 id 精确匹配");
  assert.match(block, /const claimIds = queuedIds\.filter\(\(id\) => awaiting\.has\(id\)\)/);
  assert.match(block, /pendingPromptsRef\.current = pendingPromptsRef\.current\.filter/);
});

// P2: handleAgentModeChange optimistically flips agentMode; a failed server
// call must roll the UI mode back so it never diverges from the server.
test("handleAgentModeChange rolls the optimistic mode back on failure", () => {
  const block = source.slice(
    source.indexOf("const handleAgentModeChange"),
    source.indexOf("const handleExecutePlan")
  );
  assert.match(block, /const prevMode = agentMode;/);
  const catchIdx = block.indexOf("} catch (e) {");
  assert.ok(catchIdx >= 0, "expected a catch handler");
  const rollbackIdx = block.indexOf("setAgentMode(prevMode)");
  assert.ok(rollbackIdx > catchIdx, "mode rollback must run inside the catch handler");
});

test("handleAgentModeChange updates an assigned session despite stale new-session state", () => {
  const block = source.slice(
    source.indexOf("const handleAgentModeChange"),
    source.indexOf("const handleExecutePlan")
  );
  assert.match(block, /const sid = sessionIdRef\.current;\s*if \(!sid\) return;/);
  assert.doesNotMatch(block, /if \([^)]*isNew/);
});

// P2: handleAbort optimistically stops the agent so agentRunning isn't stuck
// true when the agent_end SSE event is lost; a failed abort must restore the
// running state and reconnect the SSE stream.
test("handleAbort optimistically stops the agent and restores on failure", () => {
  const block = source.slice(
    source.indexOf("const handleAbort"),
    source.indexOf("const handleFork")
  );
  assert.match(block, /setAgentRunning\(false\);/);
  assert.match(block, /await sendAgentCommand\(sid, \{ type: "abort" \}\)/);
  assert.match(block, /await loadSession\(sid\);/);
  const catchIdx = block.indexOf("} catch (e) {");
  assert.ok(catchIdx >= 0, "expected a catch handler");
  const restoreIdx = block.indexOf("setAgentRunning(true)");
  assert.ok(restoreIdx > catchIdx, "agentRunning restore must run inside the catch handler");
  assert.match(block, /connectEvents\(sid\);/);
});

test("handleAbort separates abort failure from transcript reload failure", () => {
  // Regression: if the abort POST succeeds but the transcript reload GET
  // throws (network blip), the reload failure must NOT be treated as an abort
  // failure — restoring agentRunning after a successful abort would leave the
  // UI stuck running forever (agent_end will never arrive).
  const block = source.slice(
    source.indexOf("const handleAbort"),
    source.indexOf("const handleFork")
  );

  const abortIdx = block.indexOf('await sendAgentCommand(sid, { type: "abort" })');
  const loadIdx = block.indexOf("await loadSession(sid)");
  const restoreIdx = block.indexOf("setAgentRunning(true)");

  assert.ok(abortIdx >= 0, "abort POST expected");
  assert.ok(loadIdx >= 0, "transcript reload expected");
  assert.ok(restoreIdx >= 0, "running restore expected");

  // The restore (in the abort catch) must appear BEFORE the reload, so the
  // reload is never wrapped by the abort failure path…
  assert.ok(restoreIdx < loadIdx, "abort-catch restore must precede the reload");
  // …and nothing after the reload may restore agentRunning.
  assert.ok(
    !block.slice(loadIdx).includes("setAgentRunning(true)"),
    "a reload throw must never restore agentRunning"
  );
});

// P2: while a message is streaming the transcript may be longer than
// entryIds (SSE events carry no entry id until reload) — fork must never send
// an empty entryId to the server.
test("handleFork guards against an empty entryId", () => {
  const block = source.slice(
    source.indexOf("const handleFork"),
    source.indexOf("const navigateToLeaf")
  );
  assert.match(block, /if \(!sid \|\| !entryId\) return;/);
});

test("重试被「还在跑」挡回来时，先强制结束再发", () => {
  const block = source.slice(
    source.indexOf("const handleRetryDelivery"),
    source.indexOf("const handleAbortCompaction"),
  );
  const busyIdx = block.indexOf("isSessionBusyError(lastError)");
  const sendIdx = block.indexOf("await handleSend(message, images)");
  assert.ok(busyIdx >= 0, "重试必须识别「还在跑」这类错误");
  assert.ok(block.includes("forceStopStream(sid)"), "忙的时候要先强制结束这一轮");
  assert.ok(sendIdx > busyIdx, "必须结束后再重发，否则会再撞同一堵墙");
});

test("强制结束会 abort 并等宿主真的不再流式", () => {
  const block = source.slice(
    source.indexOf("const forceStopStream"),
    source.indexOf("const handleFork"),
  );
  const abortIdx = block.indexOf('{ type: "abort" }');
  const pollIdx = block.indexOf('{ type: "get_state" }');
  assert.ok(abortIdx >= 0, "先 abort");
  assert.ok(pollIdx > abortIdx, "abort 后 isStreaming 还没复位，必须轮询 get_state 再放行");
});

