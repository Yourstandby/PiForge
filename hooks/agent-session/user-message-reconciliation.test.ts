import assert from "node:assert/strict";
import test from "node:test";

import type { AgentMessage, UserMessage } from "../../lib/types.ts";
import {
  planCanonicalUserMessage,
  reconcileOrAppendPendingUserMessage,
  reconcilePendingUserMessage,
} from "./user-message-reconciliation.ts";

test("canonical prompt event replaces its optimistic bubble instead of duplicating it", () => {
  const optimistic: UserMessage = {
    role: "user",
    content: "Ingest / Compile",
    timestamp: 100,
    clientMessageId: "client-1",
    deliveryState: "pending",
  };
  const canonical: UserMessage = {
    role: "user",
    content: "Ingest / Compile",
    timestamp: 200,
  };

  assert.deepEqual(
    reconcilePendingUserMessage([optimistic] satisfies AgentMessage[], canonical, "client-1"),
    {
      reconciled: true,
      messages: [{ ...canonical, timestamp: 100 }],
    }
  );
});

test("an unrelated user event remains available for normal append handling", () => {
  const optimistic: UserMessage = {
    role: "user",
    content: "first prompt",
    timestamp: 100,
    clientMessageId: "client-1",
    deliveryState: "pending",
  };
  const canonical: UserMessage = {
    role: "user",
    content: "different prompt",
    timestamp: 200,
  };

  assert.deepEqual(
    reconcilePendingUserMessage([optimistic] satisfies AgentMessage[], canonical, "missing-client"),
    { reconciled: false, messages: [optimistic] }
  );
});

test("a stale pending id falls back to appending the canonical event", () => {
  const existing: UserMessage = { role: "user", content: "earlier", timestamp: 100 };
  const canonical: UserMessage = { role: "user", content: "new prompt", timestamp: 200 };

  assert.deepEqual(
    reconcileOrAppendPendingUserMessage([existing], canonical, "stale-client"),
    [existing, canonical]
  );
});

test("image message with pi's dimension note does not create a second bubble", () => {
  const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: "AAA" } };
  const optimistic = {
    role: "user" as const,
    content: [{ type: "text" as const, text: "看看这个界面" }, image],
    timestamp: 100,
    clientMessageId: "client-image",
    deliveryState: "pending" as const,
  };
  // pi 落盘时把缩放说明追加进文本，且 id 对不上（模拟事件里丢了 clientMessageId）。
  const canonical = {
    role: "user" as const,
    content: [
      {
        type: "text" as const,
        text: "看看这个界面\n\n[Image: original 2798x1800, displayed at 2000x1287. Multiply coordinates by 1.40 to map to original image.]",
      },
      image,
    ],
    timestamp: 999,
  };
  const next = reconcileOrAppendPendingUserMessage([optimistic] as AgentMessage[], canonical, "client-image");
  assert.equal(next.length, 1, "同一句话不应出现两条用户消息");
  assert.equal(next[0].timestamp, 100, "保留乐观气泡的时间戳");
});

test("a reloaded transcript without client ids still merges the echo (no second bubble)", () => {
  // 会话重载把 clientMessageId 洗掉了：界面只有落盘那条，回显再来一次。
  const reloaded: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "这个是什么? 简答" }],
    timestamp: 1_000,
  };
  const canonical: UserMessage = {
    role: "user",
    content: [
      { type: "text", text: "这个是什么? 简答" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AAA" },
      },
    ],
    timestamp: 1_400,
  };

  const plan = planCanonicalUserMessage([reloaded] satisfies AgentMessage[], canonical, null);
  assert.equal(plan.replaced, true);
  assert.equal(plan.appended, false);
  assert.equal(plan.messages.length, 1, "同一句话只能有一条用户消息");
  assert.equal(plan.messages[0].timestamp, 1_000, "保留界面上那条的时间戳");
});

test("skill/custom blocks between the bubble and the echo do not defeat the merge", () => {
  const bubble: UserMessage = { role: "user", content: "跑一下测试", timestamp: 1_000 };
  const custom = {
    role: "custom" as const,
    customType: "skills_info",
    content: "### Available Skills",
    display: true,
    timestamp: 1_200,
  };
  const canonical: UserMessage = { role: "user", content: "跑一下测试", timestamp: 1_300 };

  const plan = planCanonicalUserMessage([bubble, custom] as AgentMessage[], canonical, null);
  assert.equal(plan.messages.length, 2);
  assert.equal(plan.replaced, true);
});

test("the same text sent again much later is a real new message, not a duplicate", () => {
  const earlier: UserMessage = { role: "user", content: "继续", timestamp: 1_000 };
  const assistant = { role: "assistant" as const, content: [], timestamp: 2_000 };
  const canonical: UserMessage = { role: "user", content: "继续", timestamp: 5_000 };
  const late = { ...canonical, timestamp: 30 * 60_000 };

  const afterAssistant = planCanonicalUserMessage(
    [earlier, assistant] as AgentMessage[],
    canonical,
    null
  );
  assert.equal(afterAssistant.appended, true);

  const afterWindow = planCanonicalUserMessage([earlier] as AgentMessage[], late, null);
  assert.equal(afterWindow.appended, true, "超过对账窗口的另一轮必须新增气泡");
});

test("reload + id-tagged echo (the real regression) still leaves one bubble", () => {
  // 真实时序：乐观气泡进界面 → 新会话首发触发会话重载（id 被洗掉）→ 回显带 Host 的
  // clientMessageId 到达。三条路径都指向「替换」，任何一条失手就是两条「你」。
  const optimistic: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "这个是什么? 简答" }],
    timestamp: 1_000,
    clientMessageId: "client-echo",
    deliveryState: "pending",
  };
  const reloaded: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "这个是什么? 简答" }],
    timestamp: 1_200,
  };
  const canonical: UserMessage = {
    role: "user",
    content: [
      {
        type: "text",
        text: "这个是什么? 简答\n\n[Image: original 2798x1800, displayed at 2000x1287. Multiply coordinates by 1.40 to map to original image.]",
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AAA" },
      },
    ],
    timestamp: 1_400,
    clientMessageId: "client-echo",
  };

  const beforeReload = planCanonicalUserMessage(
    [optimistic] as AgentMessage[],
    canonical,
    "client-echo"
  );
  assert.equal(beforeReload.messages.length, 1);

  const afterReload = planCanonicalUserMessage(
    [reloaded] as AgentMessage[],
    canonical,
    "client-echo"
  );
  assert.equal(afterReload.messages.length, 1, "重载后回显也只能有一条");
  assert.equal(afterReload.replaced, true);
});

test("a replayed echo (reconnect replay buffer) is idempotent", () => {
  const canonical: UserMessage = { role: "user", content: "继续", timestamp: 1_000 };
  const merged = planCanonicalUserMessage([], canonical, "client-x").messages;
  const replayed = planCanonicalUserMessage(merged, canonical, "client-x");
  assert.equal(replayed.messages.length, 1);
});
