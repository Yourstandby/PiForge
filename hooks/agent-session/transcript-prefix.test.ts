/**
 * 结构护栏：agent_end 的落盘重载不许把「事件流刚追加的那一截」抹掉。
 *
 * 踩过的坑：宿主在 agent_end 那一刻才把排队的消息派发进会话 —— 磁盘快照里还没有
 * 这条 user 消息，SSE 回显却已经到了。按快照覆盖，屏幕上刚出现的「你」就消失了，
 * 一直等到下一轮结束才补回来（用户看到的就是「排队消息进了对话却迟迟不显示」）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { AgentMessage } from "../../lib/types.ts";
import { isTranscriptPrefix, sameTranscriptEntry } from "./transcript-prefix.ts";

const root = process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");

const user = (text: string, timestamp: number): AgentMessage =>
  ({ role: "user", content: text, timestamp }) as AgentMessage;
const assistant = (text: string, timestamp: number): AgentMessage =>
  ({ role: "assistant", content: [{ type: "text", text }], timestamp, provider: "p", model: "m" }) as unknown as AgentMessage;

test("磁盘快照只是屏幕上对话的旧前缀 → 认出来", () => {
  const live = [user("第一条", 100), assistant("答", 200), user("排队的消息", 300)];
  const snapshot = live.slice(0, 2);
  assert.equal(isTranscriptPrefix(live, snapshot), true);
});

test("时间戳对不上（客户端发出 vs 宿主落盘 / 排队延迟）仍认同一条", () => {
  assert.equal(sameTranscriptEntry(user("排队的那条", 1000), user("排队的那条", 9000)), true);
  assert.equal(sameTranscriptEntry(user("这条", 1000), user("另一条", 9000)), false);
});

test("前缀逐条对不上（压缩 / 切分支）→ 不认，仍以磁盘为准", () => {
  const live = [user("第一条", 100), assistant("答", 200)];
  const compacted = [user("压缩摘要", 900), assistant("答", 200)];
  assert.equal(isTranscriptPrefix(live, compacted), false);
});

test("快照比屏幕上还长 / 空快照 → 都不算前缀", () => {
  const live = [user("第一条", 100)];
  assert.equal(isTranscriptPrefix(live, [user("第一条", 100), assistant("答", 200)]), false);
  assert.equal(isTranscriptPrefix(live, []), false);
});

test("同一条消息的判据不认角色/时间不符，缺失时间时退回内容指纹", () => {
  assert.equal(sameTranscriptEntry(user("a", 1), user("a", 1)), true);
  assert.equal(sameTranscriptEntry(user("a", 1), assistant("a", 1)), false);
  assert.equal(sameTranscriptEntry(user("a", 1), user("b", 1)), true, "时间相同即同一条（历史里不可能同秒两条不同消息被当成前缀）");
  const noTs = { role: "custom", customType: "x", content: "c" } as AgentMessage;
  const sameNoTs = { role: "custom", customType: "x", content: "c" } as AgentMessage;
  const otherNoTs = { role: "custom", customType: "x", content: "d" } as AgentMessage;
  assert.equal(sameTranscriptEntry(noTs, sameNoTs), true);
  assert.equal(sameTranscriptEntry(noTs, otherNoTs), false);
});

test("只有 agent_end 的重载带 keepLiveTail，压缩/其它路径不带", () => {
  const session = read("hooks/useAgentSession.ts");
  assert.ok(
    /const reloadKeepsLiveTail = event\.type === "agent_end";/.test(session),
    "要按事件类型决定是否让位给实时尾巴",
  );
  assert.ok(
    /reloadKeepsLiveTail \? \{ keepLiveTail: true \} : undefined/.test(session),
    "agent_end 的 reloadSession 必须传 keepLiveTail",
  );
  const loader = read("hooks/agent-session/use-session-loader.ts");
  assert.ok(loader.includes("keepLiveTail?: boolean"), "loader 要声明这个开关");
  assert.ok(
    loader.includes("sameSession &&") && loader.includes("isTranscriptPrefix(liveTail, nextMessages)"),
    "开关生效时还要确认是同会话 + 快照只是旧前缀",
  );
});
