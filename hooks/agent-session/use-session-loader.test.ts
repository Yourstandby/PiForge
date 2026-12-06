import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { latestRequestStale } from "./use-session-loader.ts";

const source = readFileSync(new URL("./use-session-loader.ts", import.meta.url), "utf8");

test("latestRequestStale returns false while its request is the latest", () => {
  const ref = { current: 0 };
  const stale = latestRequestStale(ref);
  assert.equal(stale(), false);
});

test("latestRequestStale returns true once a newer request bumps the ref (M3)", () => {
  const ref = { current: 0 };
  const stale = latestRequestStale(ref);
  latestRequestStale(ref); // a newer call wins
  assert.equal(stale(), true);
  // and it keeps reporting stale as even newer calls arrive
  latestRequestStale(ref);
  assert.equal(stale(), true);
});

// 运行中的回合会反复重取同一个会话（工具轮次抖动 / 宿主正在写盘）。一次拿到空
// 上下文就把 messages 抹掉，界面会永久失去历史——本轮结束前没有别的重载路径。
test("同一个会话重取到空上下文时保留已上屏的对话", () => {
  assert.match(source, /const keepShown =\s*sameSession && nextMessages\.length === 0 && shownCountRef\.current > 0/);
  // agent_end 的重载还多一条「让位给事件流刚追加的那一截」（见 transcript-prefix.test.ts）。
  assert.match(source, /if \(!keepShown && !grewAfterFirstPaint && !keepLiveTail\) \{/);
});

// 首开先读文件尾窗口上屏，全量随后补齐；补齐返回更旧/更短的快照时不能覆盖新内容。
test("首开走 tail 窗口 + 全量补齐，且补齐不覆盖首屏之后新增的消息", () => {
  assert.match(source, /\{ light: true, tail: 200 \}/);
  assert.match(source, /const firstOpen = !isNew && loadedSidRef\.current !== sid/);
  assert.match(source, /shownCountRef\.current > firstPaintCount/);
});

test("一次取不到会话（d === null）不清空已上屏的对话", () => {
  const start = source.indexOf("if (d === null)");
  const end = source.indexOf("const nextMessages");
  assert.ok(start > 0 && end > start, "d === null 分支应仍存在");
  const branch = source.slice(start, end);
  assert.doesNotMatch(branch, /setMessages\(/);
});

// Wiring: loadSession and loadContext must each install a stale guard so a
// slow response cannot overwrite newer state (M3).
test("loadSession/loadContext wire per-request stale guards", () => {
  assert.match(source, /const stale = latestRequestStale\(loadReqIdRef\)/);
  assert.match(source, /const stale = latestRequestStale\(loadContextReqIdRef\)/);
});
