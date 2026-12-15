import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("Loop 按钮挂在协作开关右边，且按当前会话投 prompt", () => {
  const bar = read("components/SessionTabBar.tsx");
  assert.ok(bar.indexOf("CollabModeToggle value={collaboration}") < bar.indexOf("<LoopButton"), "按钮必须在协作开关之后");
  const wb = read("components/Workbench.tsx");
  assert.match(wb, /type: "prompt",\s*\n\s*message: LOOP_PROMPT/);
  // 新会话标签没有 session：先占一个空会话（协作面板那条通道），再投指令
  assert.match(wb, /const reserved = await reserveSession\(target\)/);
  assert.ok(!wb.includes("setDraftForTab(activeKey, LOOP_PROMPT)"), "不能再退化成只填输入框");
});

test("按钮带待批数字，动作后立刻刷新状态（不等 15s）", () => {
  const wb = read("components/Workbench.tsx");
  assert.ok(wb.includes("refreshLoopStatusRef.current()"), "start/stop 收尾都要刷一次");
  assert.match(wb, /setLoopPending\(data\.pendingApprovals\?\.length \?\? 0\)/);
  assert.match(read("components/LoopButton.tsx"), /\{!!pending && <span className="font-mono/);
});

test("loop 在跑时按钮变成停止，点它中断本会话这一轮", () => {
  const wb = read("components/Workbench.tsx");
  assert.match(wb, /\{ type: "abort" \}/);
  assert.match(wb, /setLoopRunning\(!!current && current\.finishedAt == null && !current\.outcome\)/);
  const btn = read("components/LoopButton.tsx");
  assert.match(btn, /onClick=\{running \? onStop : onStart\}/);
});

test("启动指令要求先开迭代，否则指示灯不亮", () => {
  assert.match(read("lib/loop-prompt.ts"), /iteration_start/);
});

test("启动指令显式要求 tokenCap，别让默认 50 万先触发 budget-exhausted", () => {
  const prompt = read("lib/loop-prompt.ts");
  assert.match(prompt, /tokenCap/);
  assert.match(prompt, /budget-exhausted/);
});

test("Loop 的 i18n key 中英都有", () => {
  const dict = read("lib/i18n/dictionaries.ts");
  for (const key of ["loop.start", "loop.busy", "loop.startHint", "loop.stop", "loop.stopHint", "loop.lastOutcome", "loop.pendingHint"]) {
    assert.equal(dict.split(`"${key}":`).length - 1, 2, key);
  }
});
