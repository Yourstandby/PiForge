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
  assert.match(source, /if \(!keepShown && !keepLiveTail\) \{/);
});

// 打开/重载只请求 ?light=1 的尾部窗口，不再后台全量补齐；更早历史按 before 分页。
test("首开只走 light 尾部窗口，更早历史按 before 分页", () => {
  assert.match(source, /\{ light: true \}/);
  assert.doesNotMatch(source, /fetchSession\(sid, includeState\)/);
  assert.match(source, /const firstOpen = !isNew && loadedSidRef\.current !== sid/);
  assert.match(source, /fetchContext\(sid, activeLeafIdRef\.current, \{ before: historyCursor \}\)/);
  assert.match(source, /setMessages\(\(prev\) => \[\.\.\.d\.context\.messages, \.\.\.prev\]\)/);
  assert.doesNotMatch(source, /void loadBranches\(sid, d\.filePath\)/);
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
