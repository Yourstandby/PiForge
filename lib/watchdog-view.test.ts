import test from "node:test";
import assert from "node:assert/strict";
import type { StatusNotice, WatchdogTaskView } from "../contract/domains/watchdog.ts";
import { translate } from "./i18n/index.ts";
import type { TranslationKey, TranslationValues } from "./i18n/dictionaries.ts";

/** 测试用的中文翻译器：视图层只收函数，真实文案来自词典。 */
const zh = (key: TranslationKey, values?: TranslationValues) => translate("zh-CN", key, values);
import {
  describeStall,
  doingLine,
  formatIdleSeconds,
  latestNoticeForSession,
  livenessSeconds,
  panelLight,
  pickSessionTask,
  sessionStatusDot,
  toolSummary,
} from "./watchdog-view.ts";

function task(overrides: Partial<WatchdogTaskView> = {}): WatchdogTaskView {
  return {
    taskId: "s~1",
    sessionId: "s",
    status: "running",
    startedAt: 1_000,
    lastActivityAt: 10_000,
    lastAttemptAt: 10_000,
    lastLivenessAt: 10_000,
    idleSeconds: 0,
    activeToolCount: 0,
    toolIdleSeconds: 0,
    tools: [],
    completedSteps: 3,
    attempts: 5,
    failedAttempts: 1,
    duplicateAttempts: 1,
    lastSuccessAction: "read",
    lastError: null,
    suspectedBlocker: "最近无新事件",
    pendingTool: null,
    noticeCount: 0,
    interventionCount: 0,
    lastInterventionAt: null,
    awaiting: "tool",
    verdict: { decision: "wait", headline: "等待中", evidence: [] },
    ...overrides,
  };
}

function notice(overrides: Partial<StatusNotice> = {}): StatusNotice {
  return {
    type: "stalled",
    task_id: "s~1",
    session_id: "s",
    last_activity_ts: 10_000,
    idle_seconds: 95,
    completed_steps: 3,
    last_success_action: "read",
    suspected_blocker: "工具 bash 已执行 95s 仍无输出增量",
    level: "low",
    seq: 1,
    created_at: 105_000,
    repeat: 0,
    message: "任务已 95 秒无有效进展",
    ...overrides,
  };
}

test("pickSessionTask takes the newest started task (stale active must not hide a finished turn)", () => {
  const staleActive = task({ taskId: "s~1", sessionId: "s", startedAt: 1 });
  const finished = task({ taskId: "s~2", sessionId: "s", status: "completed", startedAt: 99 });
  const other = task({ taskId: "x~1", sessionId: "x", startedAt: 100 });
  assert.equal(pickSessionTask([finished, staleActive, other], "s")?.taskId, "s~2");
  assert.equal(pickSessionTask([finished, other], "s")?.taskId, "s~2");
  assert.equal(pickSessionTask([other], "s"), null);
  assert.equal(pickSessionTask(undefined, "s"), null);
  assert.equal(pickSessionTask([staleActive], null), null);
  // 同一时间戳才让活跃的优先
  const sameTimeDone = task({ taskId: "s~3", sessionId: "s", status: "completed", startedAt: 5 });
  const sameTimeActive = task({ taskId: "s~4", sessionId: "s", status: "running", startedAt: 5 });
  assert.equal(pickSessionTask([sameTimeDone, sameTimeActive], "s")?.taskId, "s~4");
});

test("describeStall only fires past the threshold and escalates when marked stalled", () => {
  const fresh = task({ lastActivityAt: 10_000 });
  assert.equal(describeStall(fresh, { streaming: true, now: 20_000, stallMs: 90_000 }), null);

  const warn = describeStall(fresh, { streaming: true, now: 110_000, stallMs: 90_000 });
  assert.ok(warn);
  assert.equal(warn.level, "warn");
  assert.equal(warn.idleSeconds, 100);

  const stalled = describeStall(
    task({ status: "stalled", lastActivityAt: 10_000, suspectedBlocker: "卡在 bash" }),
    { streaming: true, now: 200_000, stallMs: 90_000 },
  );
  assert.ok(stalled);
  assert.equal(stalled.level, "stalled");
  assert.match(stalled.blocker, /卡在 bash/);

  // 已结束的行不因为任务停滞而改变等级判定语义：非 streaming 且未 stalled → 无提示
  assert.equal(describeStall(fresh, { streaming: false, now: 200_000 }), null);
  // 但任务真被标 stalled 时，行仍要能看到诊断
  assert.equal(describeStall(task({ status: "stalled" }), { streaming: false, now: 200_000 })?.level, "stalled");
});

test("stuckToolCallIds 只包含超阈值的工具，别的行不被连坐", () => {
  const running = task({
    status: "stalled",
    lastActivityAt: 10_000,
    pendingTool: "codemode",
    tools: [
      {
        toolCallId: "call_stuck",
        name: "codemode",
        startedAt: 10_000,
        runningSeconds: 130,
        idleSeconds: 130,
        hasOutput: false,
        overThreshold: true,
      },
      {
        toolCallId: "call_fresh",
        name: "bash",
        startedAt: 139_000,
        runningSeconds: 1,
        idleSeconds: 1,
        hasOutput: true,
        overThreshold: false,
      },
    ],
  });
  const view = describeStall(running, { streaming: true, now: 140_000, stallMs: 30_000 });
  assert.ok(view);
  assert.deepEqual(view.stuckToolCallIds, ["call_stuck"]);
  // 没有工具超阈值（例如模型自己卡在思考里）：不允许任何工具行染红
  assert.deepEqual(describeStall(task({ status: "stalled" }), { streaming: false, now: 200_000 })?.stuckToolCallIds, []);
});

test("sessionStatusDot only lights up for active tasks", () => {
  assert.equal(sessionStatusDot(null, zh), null);
  assert.equal(sessionStatusDot(task({ status: "completed" }), zh), null);
  assert.equal(sessionStatusDot(task(), zh)?.tone, "running");
  assert.equal(sessionStatusDot(task({ status: "stalled" }), zh)?.tone, "stalled");
  assert.equal(sessionStatusDot(task({ status: "failed" }), zh)?.tone, "failed");
});

test("stalled dot carries an actionable tooltip with the idle seconds", () => {
  const dot = sessionStatusDot(task({ status: "stalled", idleSeconds: 62 }), zh);
  assert.equal(dot?.tooltip, "系统检测到该任务已停滞 62 秒");
  const failed = sessionStatusDot(task({ status: "failed", idleSeconds: 120 }), zh);
  assert.equal(failed?.tooltip, "系统检测到该任务已失败（停滞 120 秒）");
  assert.match(sessionStatusDot(task({ status: "running", idleSeconds: 4 }), zh)?.tooltip ?? "", /执行中/);
});

test("latestNoticeForSession returns the newest notice for that session/task", () => {
  const notices = [
    notice({ seq: 1, type: "stalled" }),
    notice({ seq: 2, type: "recovered", task_id: "s~2" }),
    notice({ seq: 3, session_id: "x" }),
  ];
  assert.equal(latestNoticeForSession(notices, "s")?.seq, 2);
  assert.equal(latestNoticeForSession(notices, "s", "s~1")?.seq, 1);
  assert.equal(latestNoticeForSession(notices, "nope"), null);
  assert.equal(latestNoticeForSession(undefined, "s"), null);
});

test("formatIdleSeconds never shows negative time", () => {
  assert.equal(formatIdleSeconds(-3, zh), "刚刚");
  assert.equal(formatIdleSeconds(0, zh), "刚刚");
  assert.equal(formatIdleSeconds(2, zh), "2 秒前");
  assert.equal(formatIdleSeconds(95, zh), "1 分 35 秒前");
});

test("panel light turns from red back to green once the intervention resets the task", () => {
  // 介入前的红灯
  assert.deepEqual(panelLight("s", task({ status: "stalled", idleSeconds: 95 }), zh), {
    tone: "stalled",
    label: "无有效进展",
  });
  // Host 重置后（resetWatchdogAfterIntervention 返回 running + 新 lastActivityAt）
  assert.deepEqual(panelLight("s", task({ status: "running", lastActivityAt: 200_000 }), zh), {
    tone: "running",
    label: "系统运行正常",
  });
  assert.equal(panelLight(null, task(), zh).tone, "idle");
  assert.equal(panelLight("s", null, zh).tone, "idle");
  assert.equal(panelLight("s", task({ status: "failed" }), zh).tone, "failed");
  assert.equal(panelLight("s", task({ status: "completed" }), zh).tone, "idle");
});

test("一句话说清「在干嘛 + 多久了」：等模型 / 跑工具 / 卡住 / 收尾", () => {
  // task() 默认 lastActivityAt = 10_000；now = 70_000 → 已经 60 秒没有有效进展。
  const now = 70_000;
  assert.equal(doingLine(null, now, 120_000, zh), null);

  const waiting = doingLine(task({ awaiting: "model" }), now, 120_000, zh);
  assert.match(waiting?.text ?? "", /正在等模型返回/);
  assert.match(waiting?.text ?? "", /1 分/, "把「等了多久」直接写进这一句");
  assert.equal(waiting?.tone, "running");
  // 60% 阈值先变琥珀、过阈值变红：不等红灯亮起就能察觉。
  assert.equal(doingLine(task({ awaiting: "model" }), now, 90_000, zh)?.tone, "warn");
  assert.equal(doingLine(task({ awaiting: "model" }), now, 50_000, zh)?.tone, "danger");

  const runningTool = doingLine(
    task({
      awaiting: "tool",
      pendingTool: "bash",
      tools: [
        {
          toolCallId: "t1",
          name: "bash",
          startedAt: 40_000,
          runningSeconds: 30,
          idleSeconds: 30,
          hasOutput: true,
          overThreshold: false,
        },
      ],
    }),
    now,
    120_000,
    zh,
  );
  assert.match(runningTool?.text ?? "", /正在跑 bash/);
  assert.equal(runningTool?.tone, "running");

  const stalledLine = doingLine(task({ status: "stalled" }), now, 120_000, zh);
  assert.equal(stalledLine?.tone, "danger");
  assert.match(stalledLine?.text ?? "", /没动静/);
  assert.match(stalledLine?.text ?? "", /阈值 120 秒/, "卡住时把给了多久的阈值一并说出来");
  assert.match(stalledLine?.text ?? "", /read/, "带上最后成功动作，免得只看到一句「没动静」");

  assert.match(
    doingLine(task({ status: "completed" }), now, 120_000, zh)?.text ?? "",
    /这一轮已结束/,
  );
});

test("tool summary aggregates concurrent tools and heartbeat uses liveness", () => {
  assert.equal(toolSummary(null, zh), null);
  assert.equal(toolSummary(task({ activeToolCount: 0 }), zh), null);
  assert.equal(toolSummary(task({ activeToolCount: 1 }), zh), "1 个工具执行中");
  assert.equal(toolSummary(task({ activeToolCount: 6 }), zh), "6 个工具执行中");

  const view = task({ lastActivityAt: 10_000, lastLivenessAt: 40_000, activeToolCount: 6 });
  assert.equal(livenessSeconds(view, 42_000), 2, "心跳按 liveness 算（工具启动/输出都算）");
  assert.equal(livenessSeconds(view, 40_000), 0);
  assert.equal(livenessSeconds(null, 40_000), 0);
});

test("multi-session: A stalled while B runs — each surface reads only its own session", () => {
  const stalledA = task({ taskId: "A~1", sessionId: "A", status: "stalled", idleSeconds: 95 });
  const runningB = task({ taskId: "B~1", sessionId: "B", status: "running", idleSeconds: 3 });
  const tasks = [stalledA, runningB];

  // 左栏：A 红（stalled），B 蓝（running），各自独立。
  assert.equal(sessionStatusDot(pickSessionTask(tasks, "A"), zh)?.tone, "stalled");
  assert.equal(sessionStatusDot(pickSessionTask(tasks, "B"), zh)?.tone, "running");
  assert.equal(sessionStatusDot(null, zh), null);

  // 右侧面板：停在 B 时显示 B 正常，切回 A 才变红（面板只读当前会话）。
  assert.equal(panelLight("B", pickSessionTask(tasks, "B"), zh).tone, "running");
  assert.equal(panelLight("B", pickSessionTask(tasks, "B"), zh).label, "系统运行正常");
  assert.equal(panelLight("A", pickSessionTask(tasks, "A"), zh).tone, "stalled");
  assert.equal(panelLight("A", pickSessionTask(tasks, "A"), zh).label, "无有效进展");

  // B 的数据不会被 A 的卡死污染。
  const viewB = pickSessionTask(tasks, "B")!;
  assert.equal(viewB.sessionId, "B");
  assert.equal(viewB.idleSeconds, 3);
});
