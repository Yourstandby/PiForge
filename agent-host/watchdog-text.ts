/**
 * 看门狗用户可见文案（Host 侧最小词典）。
 *
 * 为什么在 Host 里有词典：结论条（verdict）、疑似阻塞点、介入回执这几句是
 * **Host 的纯规则推出来的**，UI 只负责原样渲染（见 lib/watchdog-view.ts 的注释）。
 * 既然句子由 Host 造，语言就得由 Host 决定，否则英文界面里会冒出中文句子。
 *
 * 边界：这里只放「给人看的一句话」，不放 prompt、不放任何进入模型上下文的内容。
 * 默认语言是 zh-CN（Host 老行为不变），UI 每次请求通过 `locale` 参数声明。
 */

export type WatchdogLocale = "en" | "zh-CN";

/** 未声明 locale 时的语言：保持改动前的 Host 行为，旧断言与日志不受影响。 */
export const DEFAULT_WATCHDOG_LOCALE: WatchdogLocale = "zh-CN";

/** 宽松归一化：只认 en / zh，其它一律忽略（返回 null 表示「维持现状」）。 */
export function normalizeWatchdogLocale(raw: unknown): WatchdogLocale | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value === "en" || value.startsWith("en-")) return "en";
  if (value === "zh" || value.startsWith("zh-")) return "zh-CN";
  return null;
}

type Vars = Record<string, string | number>;

interface Entry {
  en: string;
  zh: string;
}

const MESSAGES = {
  "verdict.completed": { en: "Task finished", zh: "任务已收尾" },
  "verdict.lastSuccess": { en: "Last success: {action}", zh: "最后成功动作：{action}" },
  "verdict.none": { en: "none", zh: "无" },
  "verdict.failed": {
    en: "Marked failed: no progress for {idle}s",
    zh: "已判失败：{idle} 秒无有效进展",
  },
  "verdict.backoffExhausted": {
    en: "Threshold {stall}s; backoff reminders used up",
    zh: "阈值 {stall}s，退避提醒已用尽",
  },
  "verdict.waitModel": {
    en: "Waiting for model output: {idle}s / threshold {stall}s",
    zh: "等模型输出，已 {idle}s / 阈值 {stall}s",
  },
  "verdict.modelSilent": {
    en: "No tokens from the model for {idle}s (threshold {stall}s)",
    zh: "模型侧 {idle}s 没出 token（阈值 {stall}s）",
  },
  "verdict.noProgressNoTool": {
    en: "No progress, and no tool is running",
    zh: "任务无进展，且没有工具在跑",
  },
  "verdict.toolSilent": {
    en: "{tool}: no output for {silent}s (threshold {stall}s)",
    zh: "{tool} 无输出 {silent}s（阈值 {stall}s）",
  },
  "verdict.baseline": {
    en: "Historical median {median}s ({samples} runs)",
    zh: "历史中位 {median}s（{samples} 次）",
  },
  "verdict.duplicates": {
    en: "{count} duplicate calls so far",
    zh: "已出现 {count} 次重复调用",
  },
  "verdict.stillOutputting": {
    en: "{tool} is still producing output — hold off",
    zh: "{tool} 仍在输出，先别介入",
  },
  "verdict.repeatSkip": {
    en: "Repeated {tool} calls — consider Force skip",
    zh: "重复调用 {tool}，建议强制跳过",
  },
  "verdict.withinBaseline": {
    en: "{tool} at {silent}s, still inside its normal range",
    zh: "{tool} 已 {silent}s，仍在历史正常区间",
  },
  "verdict.overThreshold": {
    en: "{tool} silent for {silent}s — try Quick prompt first",
    zh: "{tool} {silent}s 无输出，建议先极简询问",
  },
  "verdict.stillWaiting": {
    en: "{tool} at {silent}s — can wait another {left}s",
    zh: "{tool} 已 {silent}s，还能再等 {left}s",
  },

  "verdict.waitingUser": {
    en: "Waiting for your confirmation or input",
    zh: "在等你确认或操作（不算卡住）",
  },

  "status.running": { en: "Running", zh: "执行中" },
  "status.stalled": { en: "Stalled", zh: "无进展" },
  "status.failed": { en: "Failed", zh: "已失败" },
  "status.completed": { en: "Completed", zh: "已完成" },

  "notice.stalled.first": {
    en: "No effective progress for {idle}s; an async diagnostic notice was recorded (the main flow is not blocked)",
    zh: "任务已 {idle} 秒无有效进展，已记录异步诊断通知（主流程未阻塞）",
  },
  "notice.stalled.repeat": {
    en: "Still no progress (backoff reminder #{repeat}, {idle}s now)",
    zh: "任务仍无进展（第 {repeat} 次退避提醒，已 {idle} 秒）",
  },
  "notice.recovered": {
    en: "Task resumed output (no progress for {idle}s before it recovered)",
    zh: "任务已恢复输出（停滞 {idle} 秒后重新有进展）",
  },
  "notice.failed": {
    en: "No progress for {idle}s — marked failed (UI only; the model was not touched)",
    zh: "任务连续 {idle} 秒无进展，已标记失败（仅界面标记，未干预模型）",
  },

  "audit.skip": {
    en: "Manual intervention (force skip): skip instruction injected, watchdog timer reset",
    zh: "人工介入（强制跳过）：已注入跳过指令，看门狗计时已重置",
  },
  "audit.ask_brief": {
    en: "Manual intervention (quick prompt): single-question follow-up injected (no new tools), watchdog timer reset",
    zh: "人工介入（极简询问）：已注入单句追问（禁止新增工具），看门狗计时已重置",
  },
  "audit.ask": {
    en: "Manual intervention (deep diagnosis): diagnostic follow-up injected (state checks allowed), watchdog timer reset",
    zh: "人工介入（深度诊断）：已注入诊断追问（允许查状态），看门狗计时已重置",
  },

  "intervene.disabled": {
    en: "Watchdog is off (PIFORGE_WATCHDOG=0); intervention is unavailable.",
    zh: "看门狗已关闭（PIFORGE_WATCHDOG=0），介入功能不可用。",
  },
  "intervene.accepted.skip": {
    en: "Skip instruction accepted (a tool that is mid-run is interrupted before delivery)",
    zh: "已受理跳过指令（工具执行到一半时会先打断再投递）",
  },
  "intervene.accepted.ask": {
    en: "Prompt accepted; it takes effect as soon as the current tool finishes",
    zh: "已受理询问，本轮工具结束后立刻生效",
  },

  "guard.noActiveTask": {
    en: "No task is running, so there is nothing to intervene in.",
    zh: "当前没有正在执行的任务，无需介入。",
  },
  "guard.tooMany": {
    en: "This task was already intervened in {count} times, so sending is paused; finish or restart the task instead.",
    zh: "本任务已介入 {count} 次，为避免刷屏已停止发送；请直接结束或重新发起任务。",
  },
  "guard.duplicate": {
    en: "The same instruction was just sent — wait for the model to respond, then retry.",
    zh: "刚才已经发过同一条介入指令，请等模型响应后再试。",
  },

  "blocker.multi": {
    en: "{count} tools running concurrently; {tool} has been silent for {seconds}s{extra}",
    zh: "{count} 个工具并发执行中，最久的 {tool} 已 {seconds}s 无输出{extra}",
  },
  "blocker.multiExtra": { en: " (also: {others})", zh: "（另有 {others}）" },
  "blocker.singleWithOutput": {
    en: "Tool {tool} has run for {seconds}s with no new output (may be waiting on a subprocess or the network)",
    zh: "工具 {tool} 已执行 {seconds}s 仍无新的输出增量（可能卡在子进程 / 网络等待）",
  },
  "blocker.singleNoOutput": {
    en: "Tool {tool} has run for {seconds}s without any output (may be waiting on a subprocess or the network)",
    zh: "工具 {tool} 已执行 {seconds}s 仍无输出增量（可能卡在子进程 / 网络等待）",
  },
  "blocker.failures": {
    en: "{tool} failed {count} times in a row{detail}",
    zh: "{tool} 连续失败 {count} 次{detail}",
  },
  "blocker.lastError": { en: "; last error: {error}", zh: "，最近错误：{error}" },
  "blocker.failedCall": {
    en: "{tool} call failed{detail}; the model is probably retrying in place",
    zh: "{tool} 调用失败{detail}，模型可能正在原地重试",
  },
  "blocker.errorDetail": { en: " ({error})", zh: "（{error}）" },
  "blocker.noSteps": {
    en: "No successful action yet in this task; probably waiting on the upstream model",
    zh: "本任务尚无任何成功动作，可能在等待上游模型响应",
  },
  "blocker.idle": {
    en: "No recent events (the model or a tool may be stalled, or waiting upstream)",
    zh: "最近无新事件（模型或工具可能已停滞，也可能在等待上游）",
  },
} satisfies Record<string, Entry>;

export type WatchdogTextId = keyof typeof MESSAGES;

function interpolate(template: string, values?: Vars): string {
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
  );
}

/** 取一句本地化文案；缺 key 时回落到中文，绝不抛错（看门狗不能把 Host 拖死）。 */
export function watchdogText(locale: WatchdogLocale, id: WatchdogTextId, values?: Vars): string {
  const entry = MESSAGES[id];
  const template = locale === "en" ? entry.en : entry.zh;
  return interpolate(template, values);
}

/** 工具名列表的连接符（中英文各一套，避免英文里出现顿号）。 */
export function watchdogListJoin(locale: WatchdogLocale, names: readonly string[]): string {
  return names.join(locale === "en" ? ", " : "、");
}
