import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_WIRE_TOUCHES,
  guardWrite,
  noteDelegated,
  noteTouch,
  resetWireForTest,
} from "./delegate-wire.ts";

const ON = { PIFORGE_DELEGATE: "1" } as const;
const OFF = {} as const;

test("未开闸：跨目录也恒 null，且不抛", () => {
  resetWireForTest();
  assert.equal(guardWrite({ sessionId: "s1", path: "lib/a.ts" }, OFF), null);
  noteTouch({ sessionId: "s1", path: "lib/a.ts" });
  assert.equal(guardWrite({ sessionId: "s1", path: "agent-host/b.ts" }, OFF), null);
  // 值为 0 / 空串同样算没开闸（isDelegateEnabled 的判据没有被这里改写）
  assert.equal(guardWrite({ sessionId: "s1", path: "agent-host/b.ts" }, { PIFORGE_DELEGATE: "0" }), null);
  assert.equal(guardWrite({ sessionId: "s1", path: "agent-host/b.ts" }, { PIFORGE_DELEGATE: "" }), null);
});

test("开闸 + 同一个顶层目录多次触碰：每次都放行", () => {
  resetWireForTest();
  for (let i = 0; i < 5; i += 1) {
    assert.equal(guardWrite({ sessionId: "s1", path: `lib/collab/f${i}.ts` }, ON), null);
    noteTouch({ sessionId: "s1", path: `lib/collab/f${i}.ts` });
  }
  // 同级子目录仍然只算第一段（lib），不是"两个目录"
  assert.equal(guardWrite({ sessionId: "s1", path: "lib/other/deep.ts" }, ON), null);
});

test("开闸 + 跨两个顶层目录：第二次返回非 null，文案含 fleet assign 与 solo:", () => {
  resetWireForTest();
  assert.equal(guardWrite({ sessionId: "s1", path: "lib/a.ts" }, ON), null);
  noteTouch({ sessionId: "s1", path: "lib/a.ts" });
  const reason = guardWrite({ sessionId: "s1", path: "agent-host/b.ts" }, ON);
  assert.ok(reason, "跨目录且未派活时必须给文案");
  assert.match(reason, /fleet assign/);
  assert.match(reason, /solo:/);
  // 被拦下的调用没有 noteTouch —— 下一次问同一个文件仍然是拦的
  assert.ok(guardWrite({ sessionId: "s1", path: "agent-host/b.ts" }, ON));
});

test("noteDelegated 之后放行（派活是明确的逃生门）", () => {
  resetWireForTest();
  noteTouch({ sessionId: "s1", path: "lib/a.ts" });
  noteTouch({ sessionId: "s1", path: "agent-host/b.ts" });
  assert.ok(guardWrite({ sessionId: "s1", path: "app/c.tsx" }, ON));
  noteDelegated("s1");
  assert.equal(guardWrite({ sessionId: "s1", path: "app/c.tsx" }, ON), null);
  // 派活按会话立项：别的会话即使在同两个目录之间跨，也照拦
  noteTouch({ sessionId: "s2", path: "lib/a.ts" });
  assert.ok(guardWrite({ sessionId: "s2", path: "app/c.tsx" }, ON));
});

test("resetWireForTest 清空事实：原本会拦的组合重新回到放行", () => {
  resetWireForTest();
  noteTouch({ sessionId: "s1", path: "lib/a.ts" });
  noteDelegated("s1");
  resetWireForTest();
  assert.equal(guardWrite({ sessionId: "s1", path: "lib/a.ts" }, ON), null);
  assert.equal(guardWrite({ sessionId: "s1", path: "agent-host/b.ts" }, ON), null);
});

test("触碰 210 次不炸，FIFO 只留最近 200 条（最旧的目录跨度被淘汰）", () => {
  resetWireForTest();
  for (let i = 0; i < 10; i += 1) noteTouch({ sessionId: "s1", path: `old/f${i}.ts` });
  for (let i = 0; i < MAX_WIRE_TOUCHES; i += 1) noteTouch({ sessionId: "s1", path: `new/f${i}.ts` });
  // 若没做 FIFO 淘汰：old/ 与 new/ 两个顶层目录 → 会拦。淘汰后只剩 new/。
  assert.equal(guardWrite({ sessionId: "s1", path: "new/last.ts" }, ON), null);
  // 但状态不是被清空：再跨一个目录仍然拦得住
  assert.ok(guardWrite({ sessionId: "s1", path: "other/z.ts" }, ON));
});
