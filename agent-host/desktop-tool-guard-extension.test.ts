import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_TOOL_GUARD,
  TIMEOUT_HINT,
  TURN_BUDGET,
  TURN_BUDGET_EXHAUSTED_HINT,
  TURN_SELF_CHECK_HINT,
  CODEMODE_SINGLE_CALL_HINT,
  countScriptToolCalls,
  createDesktopToolGuardFactory,
  createParallelTracker,
  createTurnBudgetTracker,
  emptyToolGuardStats,
  guardShellTimeout,
  isHeavyCommand,
  isTimeoutError,
  parallelAdvisory,
  resolveLoopTurnBudget,
  resolveToolGuard,
  resolveTurnBudget,
  type ToolGuardConfig,
} from "./desktop-tool-guard-extension.ts";

const CONFIG: ToolGuardConfig = { ...DEFAULT_TOOL_GUARD };

test("countScriptToolCalls counts tool calls in a script, not the surrounding JS", () => {
  assert.equal(countScriptToolCalls("const r = await tools.bash({command: 'ls'}); console.log(r.output);"), 1);
  assert.equal(
    countScriptToolCalls("await Promise.allSettled([tools.read({path:'a'}), tools.bash({command:'ls'})]);"),
    2,
  );
  assert.equal(countScriptToolCalls("return ALL_TOOLS.length;"), 0, "没有 tools.* 调用就是 0，不能当成 1");
});

test("a single-call codemode script gets one batching reminder per user turn", () => {
  const hooks = hookInto();
  const single = { code: "const r = await tools.bash({command: 'ls'}); console.log(r.output);" };
  hooks.call({ toolName: "codemode", toolCallId: "s1", input: single });
  const first = hooks.result({ toolCallId: "s1", content: [{ type: "text", text: "Script completed" }], isError: false }) as {
    content: { text: string }[];
  };
  assert.match(first.content.map((b) => b.text).join("\n"), /只调了 1 个工具/);

  // 同一轮里第二个单调用脚本直接拦下，逼模型合并成一个脚本。
  const second = hooks.call({ toolName: "codemode", toolCallId: "s2", input: single }) as
    | { block?: boolean; reason?: string }
    | undefined;
  assert.equal(second?.block, true);
  assert.match(second?.reason ?? "", /并进一个 codemode 脚本/);

  // 串行依赖用 // serial 放行。
  const serial = hooks.call({
    toolName: "codemode",
    toolCallId: "s2b",
    input: { code: "// serial\nconst r = await tools.bash({command: 'ls'}); console.log(r.output);" },
  });
  assert.equal(serial, undefined);

  // 新用户轮：重新提醒一次。
  hooks.start();
  hooks.call({ toolName: "codemode", toolCallId: "s3", input: single });
  const again = hooks.result({ toolCallId: "s3", content: [], isError: false }) as { content: { text: string }[] };
  assert.match(again.content.map((b) => b.text).join("\n"), /只调了 1 个工具/);

  // 真正批量的脚本不该被念。
  const batch = { code: "await Promise.all([tools.read({path:'a'}), tools.read({path:'b'}), tools.read({path:'c'})]);" };
  hooks.call({ toolName: "codemode", toolCallId: "s4", input: batch });
  assert.equal(hooks.result({ toolCallId: "s4", content: [], isError: false }), undefined);
  assert.equal(CODEMODE_SINGLE_CALL_HINT.includes("2–3 个调用"), true);
});

test("a shell call without timeout gets a default instead of running forever", () => {
  const input: Record<string, unknown> = { command: "grep -rn foo ." };
  const outcome = guardShellTimeout(input, CONFIG);
  assert.deepEqual(outcome, { seconds: 45, action: "defaulted" });
  assert.equal(input.timeout, 45);
});

test("heavy commands get enough runway but still have a ceiling", () => {
  const input: Record<string, unknown> = { command: "npm run dist" };
  const outcome = guardShellTimeout(input, CONFIG);
  assert.deepEqual(outcome, { seconds: 300, action: "defaulted" });
  assert.equal(input.timeout, 300);

  const huge: Record<string, unknown> = { command: "npm run test", timeout: 100_000 };
  assert.deepEqual(guardShellTimeout(huge, CONFIG), { seconds: 300, action: "clamped" });
  assert.equal(huge.timeout, 300);
});

test("an explicit reasonable timeout is kept verbatim", () => {
  const input: Record<string, unknown> = { command: "node scripts/measure-prefix.mjs", timeout: 300 };
  assert.deepEqual(guardShellTimeout(input, CONFIG), { seconds: 300, action: "kept" });
  assert.equal(input.timeout, 300);
});

test("over-long timeouts are clamped, so one hang cannot hold a batch for minutes", () => {
  const input: Record<string, unknown> = { command: "grep -rn foo .", timeout: 5000 };
  assert.deepEqual(guardShellTimeout(input, CONFIG), { seconds: 300, action: "clamped" });
  assert.equal(input.timeout, 300);
});

test("invalid timeout values are repaired rather than making pi throw", () => {
  for (const raw of ["300", 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const input: Record<string, unknown> = { command: "ls", timeout: raw };
    const outcome = guardShellTimeout(input, CONFIG);
    assert.equal(outcome?.action, "repaired", `raw=${String(raw)}`);
    assert.equal(input.timeout, 45);
  }
});

test("heavy detection does not misfire on ordinary exploration", () => {
  assert.equal(isHeavyCommand("npm run test"), true);
  assert.equal(isHeavyCommand("node scripts/measure-prefix.mjs --turns 2"), true);
  assert.equal(isHeavyCommand("npx tsc --noEmit"), true);
  assert.equal(isHeavyCommand("grep -rn \"foo\" agent-host | head -20"), false);
  assert.equal(isHeavyCommand("git status --short"), false);
  assert.equal(isHeavyCommand("ls -la"), false);
});

test("the parallel advisory fires once per batch, then resets after the batch drains", () => {
  const tracker = createParallelTracker(8);
  const advisories: string[] = [];
  for (let i = 1; i <= 12; i += 1) {
    const advisory = tracker.begin(`call-${i}`, false);
    if (advisory) advisories.push(advisory);
  }
  assert.equal(advisories.length, 1, "only one advisory per batch, not one per excess call");
  assert.match(advisories[0]!, /并行 9 个调用/);
  assert.equal(tracker.peakParallel, 12);

  // 批次清空后重新计数。
  for (let i = 1; i <= 12; i += 1) tracker.end(`call-${i}`);
  assert.equal(tracker.size, 0);
  const again: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    const advisory = tracker.begin(`next-${i}`, false);
    if (advisory) again.push(advisory);
  }
  assert.equal(again.length, 1);
});

test("nested calls (a codemode script) never count toward the parallel budget", () => {
  const tracker = createParallelTracker(2);
  assert.equal(tracker.begin("outer", false), undefined);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(tracker.begin(`outer/${i}`, true), undefined);
  }
  assert.equal(tracker.size, 1);
  assert.equal(tracker.peakParallel, 1);
});

test("timeout errors are recognised, ordinary errors are not", () => {
  assert.equal(isTimeoutError("timeout: 120"), true);
  assert.equal(isTimeoutError("Error: timeout:600\n"), true);
  assert.equal(isTimeoutError("exit code 1"), false);
  assert.equal(isTimeoutError("no such file"), false);
});

function hookInto(options?: {
  enabled?: () => boolean;
  env?: Record<string, string | undefined>;
  agentDir?: string;
  sessionId?: string;
  isLoopEnabled?: () => boolean;
}) {
  const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
  const pi = {
    on: (name: string, cb: (event: unknown, ctx?: unknown) => unknown) => {
      handlers[name] = cb;
      return () => {};
    },
  };
  createDesktopToolGuardFactory(options)(pi as never);
  const sessionId = options?.sessionId ?? "test-session";
  const ctx = { sessionManager: { getSessionId: () => sessionId } };
  return {
    start: () => handlers.before_agent_start?.({}, ctx),
    call: (event: unknown) => handlers.tool_call?.(event, ctx),
    result: (event: unknown) => handlers.tool_result?.(event, ctx),
    end: (event: unknown) => handlers.message_end?.(event, ctx),
  };
}

test("the extension patches timeout in place and leaves the input otherwise untouched", () => {
  const hooks = hookInto();
  const input: Record<string, unknown> = { command: "git status --short", timeout: undefined };
  hooks.call({ toolName: "bash", toolCallId: "c1", input });
  assert.equal(input.timeout, 45);

  const noTimeout: Record<string, unknown> = { command: "pwsh -c 'ls'" };
  hooks.call({ toolName: "powershell", toolCallId: "c2", input: noTimeout });
  assert.equal(noTimeout.timeout, 45);

  // 非 shell 工具不动任何参数。
  const readInput: Record<string, unknown> = { path: "a.ts" };
  hooks.call({ toolName: "read", toolCallId: "c3", input: readInput });
  assert.deepEqual(readInput, { path: "a.ts" });
});

test("a timeout result keeps its original text and only appends the fix-up hint", () => {
  const hooks = hookInto();
  hooks.call({ toolName: "bash", toolCallId: "c9", input: { command: "sleep 999" } });
  const out = hooks.result({
    toolName: "bash",
    toolCallId: "c9",
    input: { command: "sleep 999" },
    content: [{ type: "text", text: "timeout:120" }],
    isError: true,
  }) as { content: Array<{ text: string }> } | undefined;

  assert.ok(out, "timeout errors must get the hint");
  assert.equal(out.content.length, 2);
  assert.equal(out.content[0]!.text, "timeout:120");
  assert.equal(out.content[1]!.text, TIMEOUT_HINT);
});

test("successful results are not rewritten and non-timeout errors stay verbatim", () => {
  const hooks = hookInto();
  const ok = hooks.result({
    toolName: "bash",
    toolCallId: "c10",
    input: { command: "ls" },
    content: [{ type: "text", text: "a.ts b.ts" }],
    isError: false,
  });
  assert.equal(ok, undefined);

  const failed = hooks.result({
    toolName: "bash",
    toolCallId: "c11",
    input: { command: "ls nope" },
    content: [{ type: "text", text: "exit code 2" }],
    isError: true,
  });
  assert.equal(failed, undefined);
});

test("PIFORGE_TOOL_GUARD=0 disables every mutation", () => {
  const config = resolveToolGuard({ PIFORGE_TOOL_GUARD: "0" });
  assert.equal(config.enabled, false);

  const hooks = hookInto({ env: { PIFORGE_TOOL_GUARD: "0" } });
  const input: Record<string, unknown> = { command: "sleep 999" };
  hooks.call({ toolName: "bash", toolCallId: "c12", input });
  assert.equal(input.timeout, undefined, "disabled guard must not touch the call");
});

test("env overrides let the guard be tuned without touching code", () => {
  const config = resolveToolGuard({
    PIFORGE_TOOL_TIMEOUT_SECONDS: "30",
    PIFORGE_TOOL_TIMEOUT_MAX_SECONDS: "90",
    PIFORGE_TOOL_TIMEOUT_HEAVY_SECONDS: "45",
    PIFORGE_TOOL_MAX_PARALLEL: "3",
  });
  assert.deepEqual(config, {
    enabled: true,
    defaultSeconds: 30,
    maxSeconds: 90,
    heavySeconds: 45,
    maxParallel: 3,
  });
  const input: Record<string, unknown> = { command: "npm run test" };
  assert.deepEqual(guardShellTimeout(input, config), { seconds: 45, action: "defaulted" });
});

test("stats start empty and the advisory text names the actual numbers", () => {
  assert.deepEqual(emptyToolGuardStats(), {
    defaulted: 0,
    clamped: 0,
    repaired: 0,
    advisories: 0,
    timeoutHints: 0,
    peakParallel: 0,
    turnSelfChecks: 0,
    turnBudgetHits: 0,
    singleCallScripts: 0,
    singleCallHints: 0,
    singleCallBlocks: 0,
  });
  assert.match(parallelAdvisory(25, 8), /并行 25 个调用（建议 ≤8）/);
  assert.match(parallelAdvisory(25, 8), /codemode/);
});

test("the turn budget self-checks after one full batch and closes the line after two", () => {
  const tracker = createTurnBudgetTracker();
  assert.equal(TURN_BUDGET.softLimit, 12);
  assert.equal(TURN_BUDGET.hardLimit, 24);
  const hints: (string | undefined)[] = [];
  for (let i = 0; i < 25; i += 1) hints.push(tracker.use(false));
  assert.equal(hints[11], TURN_SELF_CHECK_HINT);
  assert.equal(hints[23], TURN_BUDGET_EXHAUSTED_HINT);
  assert.equal(hints[24], TURN_BUDGET_EXHAUSTED_HINT, "超预算后每次都要提醒，而不是只提醒一次");
  assert.equal(hints.slice(0, 11).find(Boolean), undefined);

  // 新用户轮重新计数。
  tracker.reset();
  assert.equal(tracker.used, 0);
  assert.equal(tracker.use(true), undefined, "codemode 嵌套调用不重复计数");
  assert.equal(tracker.used, 0);
});

test("the extension appends the self-check and exhaustion hints to tool results", () => {
  const hooks = hookInto();
  let hint: unknown;
  for (let i = 1; i <= 24; i += 1) {
    const id = `t${i}`;
    hooks.call({ toolName: "read", toolCallId: id, input: {} });
    hint = hooks.result({ toolCallId: id, content: [{ type: "text", text: "ok" }], isError: false });
  }
  const text = (hint as { content: { text: string }[] }).content.map((b) => b.text).join("\n");
  assert.match(text, /24 次调用已用完/);

  const second = hookInto();
  second.start();
  for (let i = 1; i <= 11; i += 1) {
    second.call({ toolName: "read", toolCallId: `s${i}`, input: {} });
    assert.equal(second.result({ toolCallId: `s${i}`, content: [], isError: false }), undefined);
  }
  second.call({ toolName: "read", toolCallId: "s12", input: {} });
  const twelfth = second.result({ toolCallId: "s12", content: [], isError: false }) as {
    content: { text: string }[];
  };
  assert.match(twelfth.content.map((b) => b.text).join("\n"), /批后自检/);
});

function settingsDir(toolGuard?: Record<string, number>): string {
  const dir = mkdtempSync(join(tmpdir(), "tool-guard-settings-"));
  writeFileSync(
    join(dir, "desktop-settings.json"),
    JSON.stringify({ defaultAgentMode: "full", defaultToolPreset: "default", ...(toolGuard ? { toolGuard } : {}) }),
  );
  return dir;
}

test("turn budget limits come from settings: normal 24, loop 120 by default", () => {
  assert.equal(resolveTurnBudget({}).hardLimit, 24);
  assert.equal(resolveTurnBudget({}, { maxCallsPerRound: 30 }).hardLimit, 30);
  assert.equal(resolveLoopTurnBudget({}).hardLimit, 120);
  assert.equal(resolveLoopTurnBudget({}).softLimit, 0, "loop 不带 12 次自检软提示");
  assert.equal(resolveLoopTurnBudget({}, {}).hardLimit, 120);
  assert.equal(resolveLoopTurnBudget({}, { loopMaxCallsPerRound: 60 }).hardLimit, 60);
  assert.equal(resolveTurnBudget({ PIFORGE_TURN_BUDGET_HARD: "40" }).hardLimit, 40);
  assert.equal(resolveTurnBudget({ PIFORGE_TURN_BUDGET_HARD: "40" }, { maxCallsPerRound: 30 }).hardLimit, 30);
});

test("normal chat still stops at a configurable limit and the hint names it", () => {
  const hooks = hookInto({ agentDir: settingsDir({ maxCallsPerRound: 30 }) });
  hooks.start();
  let hint: unknown;
  for (let i = 1; i <= 29; i += 1) {
    hooks.call({ toolName: "read", toolCallId: `c${i}`, input: {} });
    hint = hooks.result({ toolCallId: `c${i}`, content: [], isError: false });
  }
  assert.equal(hint, undefined, "29 次还没到配置上限 30");
  hooks.call({ toolName: "read", toolCallId: "c30", input: {} });
  const text = (hooks.result({ toolCallId: "c30", content: [], isError: false }) as { content: { text: string }[] })
    .content.map((b) => b.text).join("\n");
  assert.match(text, /30 次调用已用完/);
});

test("loop 开关关闭时不认复杂档：不注入 loop_run 指令也不放宽预算", async () => {
  const { setActiveLoopTier } = await import("../lib/loop-tier.ts");
  setActiveLoopTier("tier-off", "complex");
  const hooks = hookInto({ sessionId: "tier-off", isLoopEnabled: () => false });
  assert.equal(hooks.start(), undefined, "loop_enabled=false 时不注入复杂档指令");
  for (let i = 1; i <= 24; i += 1) {
    hooks.call({ toolName: "read", toolCallId: `o${i}`, input: {} });
    hooks.result({ toolCallId: `o${i}`, content: [], isError: false });
  }
  const blocked = hooks.call({ toolName: "read", toolCallId: "o25", input: {} }) as { block?: boolean };
  assert.equal(blocked?.block, true, "仍按默认 24 次上限拦");
  setActiveLoopTier("tier-off", "default");
});

test("持续跑/复杂档本轮 token 预算耗尽后宿主真的拦下顶层调用", async () => {
  const { setActiveLoopTier } = await import("../lib/loop-tier.ts");
  const hooks = hookInto({ sessionId: "tier-session" });
  setActiveLoopTier("tier-session", "complex");
  hooks.start();
  const usage = { input: 5000, output: 4000, cacheRead: 2_500_000, cacheWrite: 0 };
  hooks.end({ message: { role: "assistant", usage } });
  hooks.end({ message: { role: "assistant", usage } });
  const blocked = hooks.call({ toolName: "read", toolCallId: "t1", input: {} }) as { block: boolean; reason: string };
  assert.equal(blocked?.block, true, "超 5M tokens 后顶层调用必须被拦下");
  assert.match(blocked.reason, /token 预算已用完/);
  assert.equal(
    hooks.call({ toolName: "read", toolCallId: "t2", parentToolCallId: "t1", input: {} }),
    undefined,
    "嵌套调用不拦",
  );
  // 默认档不启用 token 硬闸（原有 24 次提醒不变）。
  setActiveLoopTier("tier-session", "default");
  hooks.start();
  hooks.end({ message: { role: "assistant", usage: { input: 9_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  assert.equal(hooks.call({ toolName: "read", toolCallId: "t3", input: {} }), undefined);
});

test("到硬上限后顶层工具调用被真正拦下（默认 24），嵌套不拦，新轮复位", () => {
  const hooks = hookInto({ sessionId: "cap-session" });
  hooks.start();
  for (let i = 1; i <= 24; i += 1) {
    hooks.call({ toolName: "read", toolCallId: `c${i}`, input: {} });
    hooks.result({ toolCallId: `c${i}`, content: [], isError: false });
  }
  const blocked = hooks.call({ toolName: "read", toolCallId: "c25", input: {} }) as { block: boolean; reason: string };
  assert.equal(blocked?.block, true, "第 25 次顶层调用必须被拦下");
  assert.match(blocked.reason, /24 次调用已用完/);
  assert.equal(
    hooks.call({ toolName: "read", toolCallId: "c26", parentToolCallId: "c25", input: {} }),
    undefined,
    "嵌套调用不拦",
  );
  hooks.start();
  assert.equal(hooks.call({ toolName: "read", toolCallId: "n1", input: {} }), undefined, "新用户轮复位");
});

test("loop rounds after loop_run(tier: complex) get 120 calls instead of 24", () => {
  const hooks = hookInto({ agentDir: settingsDir() });
  hooks.start();
  hooks.call({ toolName: "loop_run", toolCallId: "l0", input: { tier: "complex" } });
  hooks.result({ toolCallId: "l0", content: [], isError: false });
  let hint: unknown;
  for (let i = 1; i <= 119; i += 1) {
    hooks.call({ toolName: "read", toolCallId: `r${i}`, input: {} });
    hint = hooks.result({ toolCallId: `r${i}`, content: [], isError: false });
    assert.equal(hint, undefined, `loop 第 ${i} 次不该被拦`);
  }
  hooks.call({ toolName: "read", toolCallId: "r120", input: {} });
  hint = hooks.result({ toolCallId: "r120", content: [], isError: false });
  const text = (hint as { content: { text: string }[] }).content.map((b) => b.text).join("\n");
  assert.match(text, /120 次调用已用完/);
});

test("settings changes take effect on the next user turn without restarting", () => {
  const dir = settingsDir({ maxCallsPerRound: 24 });
  const hooks = hookInto({ agentDir: dir });
  hooks.start();
  for (let i = 1; i <= 24; i += 1) {
    hooks.call({ toolName: "read", toolCallId: `d${i}`, input: {} });
  }
  const first = hooks.result({ toolCallId: "d24", content: [], isError: false }) as { content: { text: string }[] };
  assert.match(first.content.map((b) => b.text).join("\n"), /24 次调用已用完/);

  writeFileSync(
    join(dir, "desktop-settings.json"),
    JSON.stringify({ defaultAgentMode: "full", defaultToolPreset: "default", toolGuard: { maxCallsPerRound: 40 } }),
  );
  hooks.start();
  let hint: unknown;
  for (let i = 1; i <= 39; i += 1) {
    hooks.call({ toolName: "read", toolCallId: `n${i}`, input: {} });
    hint = hooks.result({ toolCallId: `n${i}`, content: [], isError: false });
  }
  assert.equal(hint, undefined);
  hooks.call({ toolName: "read", toolCallId: "n40", input: {} });
  const next = hooks.result({ toolCallId: "n40", content: [], isError: false }) as { content: { text: string }[] };
  assert.match(next.content.map((b) => b.text).join("\n"), /40 次调用已用完/);
});
