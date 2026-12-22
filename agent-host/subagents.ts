/**
 * Sub-agent manager (v0.5.0 stage 7).
 *
 * Each child agent is a separate AgentSession with:
 *   - its own in-memory SessionManager (never touches the parent JSONL)
 *   - no user extensions / MCP / desktop tools (no recursion, no UI side effects)
 *   - read-only builtin tools (read / grep / find / ls)
 *   - the parent's model + thinking level
 *
 * The manager tracks live status/output for the Agents panel and returns the
 * child's final answer to the `spawn_agent` tool.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  SessionManager,
  createHostAgentSession,
  getAgentDir,
} from "./sdk-adapter.ts";
import { checkDelegationCapacity } from "./collab-capacity.ts";
import { loadModelCurrencies, resolveModelCostCurrency } from "../lib/model-currency-server.ts";
import { createContextPager } from "./context-paging.ts";
import { createImageHistoryPass } from "./image-history.ts";
import type { ThinkingLevel } from "./sdk-adapter.ts";
import type { Model } from "./sdk-adapter.ts";
import type {
  SubagentLifecycleEvent,
  SubagentPoolBudget,
  SubagentThoughtView,
  SubagentToolCallView,
  SubagentView,
} from "../contract/domains/subagents.ts";
import { getSharedAuxRuntime } from "./aux-models.ts";
import { getCollabBoard } from "./collab-board.ts";
import { peopleRequestOf } from "../lib/collab/people-request.ts";
import { summarize } from "../lib/collab/summary.ts";
import { assistantTextLength } from "./progress-tracker.ts";
import { checkSubagentVerification } from "./subagent-verification.ts";
import { evidenceGapNotice } from "./subagent-report.ts";
import { maybeAutoResume } from "./auto-resume.ts";
import { BOARD_MAX_ENTRIES, type BoardEntry } from "../contract/domains/board.ts";
import {
  buildSubagentFailureReport,
  checkContextBreaker,
  billedContextTokens,
  checkTurnBudget,
  condenseReport,
  guardFailureText,
  resolveSubagentMaxTurns,
  type GuardTrip,
} from "./agent-guards.ts";
import {
  createBudgetLedger,
  poolCapFor,
  poolUsedRatio,
  POOL_WARN_RATIO,
  resolveSubagentBudget,
  resolveSpawnMaxTurns,
  type BudgetLedger,
  type TaskPlanShape,
} from "./subagent-budget.ts";
import { createOutputGuardExtension } from "./subagent-output-guard.ts";
import { childToolSummary, resolveChildTools, type ResolvedChildTools } from "./tool-grants.ts";
import { seatFor } from "./seat-registry.ts";
import { resolveCapabilities, type CapabilityGrant } from "./seat-capabilities.ts";
import {
  buildSubagentSystemPrompt,
  resolveSubagentPromptVariant,
  type SubagentPromptVariant,
} from "./subagent-prompt.ts";
import {
  advanceProgress,
  checkProgressBudget,
  initialProgressState,
  isProgressTool,
  type ProgressState,
} from "./progress-guard.ts";
import { resolveChildSessionDir } from "./session-isolation.ts";
import { closeChildWorkspace, openChildWorkspace, type ChildWorkspace } from "./subagent-worktree.ts";
import { bindBoardScope, unbindBoardScope } from "./board-scope.ts";
/** 思考正文的有界截断：面板只画最近几段，别把整条推理搬进事件流。 */
const THOUGHT_MAX_CHARS = 1600;
const THOUGHTS_MAX_ITEMS = 8;
/**
 * 交付清单的 ref 约定：
 * 声明写 kind:"task"，收口写 kind:"artifact"，两边都用 task:<子 Agent id>。
 * 前端 lib/collab/model.ts 的 buildView 按这个前缀配对，别改名。
 */
export function deliveryRefFor(agentId: string): string {
  return "task:" + agentId;
}

/** 从助手消息里取思考正文：内容块 type=thinking 才计入。 */
export function thinkingTextOf(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    const value = block.thinking ?? (block.type === "thinking" ? block.text : undefined);
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  return parts.join("\n\n").slice(-THOUGHT_MAX_CHARS);
}

/** 该轮用量 → 事件字段（缺 costing 时不塞 0 成本）。 */
export function usageOf(message: unknown): SubagentThoughtView["usage"] {
  const typed = message as {
    provider?: string;
    model?: string;
    usage?: {
      input?: number;
      cacheRead?: number;
      output?: number;
      cost?: { total?: number; currency?: string };
    };
  } | null;
  const usage = typed?.usage;
  if (!usage) return undefined;
  const out = {
    input: usage.input ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    output: usage.output ?? 0,
  };
  const cost = usage.cost?.total;
  if (typeof cost !== "number") return out;
  const costCurrency = resolveModelCostCurrency(
    typed?.provider,
    typed?.model,
    usage.cost?.currency,
    loadModelCurrencies(getAgentDir()),
  );
  return { ...out, cost, costCurrency };
}

/** 把一轮思考并进记录（有界，去重同轮原文）。 */
export function pushThought(record: { view: { thoughts?: SubagentThoughtView[] } }, thought: SubagentThoughtView): void {
  const list = (record.view.thoughts ??= []);
  list.push(thought);
  if (list.length > THOUGHTS_MAX_ITEMS) list.splice(0, list.length - THOUGHTS_MAX_ITEMS);
}


const MAX_RUNNING = 4;
/** 同时存在的完整明细上限（非驻留）。超过后最早的那些先瘦身成摘要。 */
const MAX_FINISHED = 20;
/** 摘要上限：瘦身后的记录再按摘要保留这么多条，之后才真正从内存删。 */
const MAX_SUMMARIES = 200;
/** 驻留观察上限：只有明确要留的才算，仍然封顶，避免又变成无界增长。 */
const MAX_RESIDENT = 8;
/** 瘦身后保留的输出字符数。 */
const RECLAIM_OUTPUT_CHARS = 4_000;
const MAX_OUTPUT_CHARS = 20_000;
const SUBAGENT_TIMEOUT_MS = 15 * 60_000;
/**
 * 运行时没有提供工具清单时的兜底（老调用点 / 单测）。
 * 默认按「核心工具可下放」处理，不再退回只读：只读会让子 Agent 变瞎子。
 */
const DEFAULT_CHILD_TOOLS = ["bash", "edit", "find", "grep", "ls", "read", "write"];

export class SubagentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubagentError";
  }
}

interface SubagentRecord {
  view: SubagentView;
  session: Awaited<ReturnType<typeof createHostAgentSession>>["session"] | null;
  abort: AbortController;
  timedOut: boolean;
  lastAssistantText: string;
  /** 省钱阀门：子 Agent 自己的对话轮数（最多 3 轮）。 */
  assistantTurns: number;
  /** 省钱阀门：最近一次观测到的上下文 token。 */
  contextTokens: number | null;
  /** 派活时定下的上下文预算（显式 / 环境变量 / 按计划估，见 subagent-budget.ts）。 */
  contextBudget: number;
  /** 是否已经做过一次应急压缩：压缩过仍超预算才真熔断（见 checkContextBreaker 三态）。 */
  contextCompacted: boolean;
  /** 连续多少轮「压不出任何可外置内容」。见熔断分支的说明。 */
  contextFlatTurns?: number;
  /** 上一轮的用量：判断"压不动"时上下文是否还在涨。 */
  contextPrevTokens?: number;
  /** 预算档位（probe / normal / heavy / sweep）：面板与回包都要报它。 */
  budgetTier: string;
  /** 上一次推送流式末尾的时刻（节流用）。 */
  streamPushedAt: number;
  /** 会话级预算账本（共享）：派活时预留、每轮结算、收尾退余额。 */
  ledger: BudgetLedger;
  /** 本 Agent 从池子预留了多少（收尾把没用掉的退回去）。 */
  reserved: number;
  /** 已经结算进账本的累计 token（只结算增量，不重复记账）。 */
  settledTokens: number;
  /** 省钱阀门：轮数上限（`PIFORGE_SUBAGENT_MAX_TURNS`，默认 6）；null = 无硬上限。 */
  maxTurns: number | null;
  /** 熔断原因（命中后立刻中断，并把原因回给主 Agent）。 */
  guardTrip: GuardTrip | null;
  /** 累计用量（成本 / 输出 token 采集：面板与对照实验共用）。 */
  usage: { input: number; cacheRead: number; output: number; cost: number };
  /** 空转计数（按可观测事件推进，见 progress-guard.ts）。 */
  progress: ProgressState;
  /** 本轮是否已经出现过进展工具（在 assistant 回合结束时结算）。 */
  progressThisTurn: boolean;
  /** 本轮第一次开口的时刻：思考耗时（thought.ms）的起点，message_end 结算后清掉。 */
  turnStartedAt?: number;
}

const records = new Map<string, SubagentRecord>();

/**
 * 会话级预算账本：每个父会话一个，跨子 Agent 共享。
 *
 * 首次取用时用「内存里已有 record 的实耗」播种一次：进程内重启/HMR 之后
 * 账本不能凭空从 0 开始，否则同一会话的老账被重算一遍等于多给一倍额度。
 */
const ledgers = new Map<string, BudgetLedger>();

function ledgerFor(parentSessionId: string, windowTokens?: number | null): BudgetLedger {
  let ledger = ledgers.get(parentSessionId);
  if (!ledger) {
    ledger = createBudgetLedger(poolCapFor(windowTokens));
    const seeded = spentTokensForSession(parentSessionId);
    if (seeded > 0) ledger.settle(seeded);
    ledgers.set(parentSessionId, ledger);
  }
  return ledger;
}

/** 各父会话的协作场账本快照（key = parentSessionId）：面板画「场预算 已用/上限」用。 */
export function listSubagentPools(): Record<string, SubagentPoolBudget> {
  const out: Record<string, SubagentPoolBudget> = {};
  for (const [sessionId, ledger] of ledgers) out[sessionId] = ledger.snapshot();
  return out;
}

/** 本会话已经烧掉的 token（会话总预算用它判余额，见 subagent-budget.ts）。 */
function spentTokensForSession(parentSessionId: string): number {
  let total = 0;
  for (const record of records.values()) {
    if (record.view.parentSessionId !== parentSessionId) continue;
    total += record.usage.input + record.usage.output;
  }
  return total;
}
const listeners = new Set<(event?: SubagentLifecycleEvent) => void>();

export function onSubagentsChange(listener: (event?: SubagentLifecycleEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(event?: SubagentLifecycleEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      console.error("subagent listener failed:", error);
    }
  }
}

/** 「18.2k」这种紧凑写法：面板一行里要塞额度、用量与档位。 */
function compactTokens(tokens: number): string {
  return tokens >= 1_000 ? Math.round(tokens / 100) / 10 + "k" : String(tokens);
}

/**
 * 预算一行：回给主 Agent，让它知道「还会不会有下一轮」以及这一档的额度是多少。
 *
 * 不写这一行时，主 Agent 只能从「轮数上限已用满」这种失败回包里反推预算 ——
 * 那时钱已经花掉了。事前看得见额度，才谈得上主动拆小任务或显式加预算。
 */
function budgetLineOf(record: SubagentRecord): string {
  const turns = record.maxTurns === null
    ? `${record.assistantTurns}/no hard cap`
    : `${record.assistantTurns}/${record.maxTurns} (+grace)`;
  const used = record.contextTokens === null ? "n/a" : compactTokens(record.contextTokens);
  const tier = record.budgetTier ? ` · tier ${record.budgetTier}` : "";
  const pool = record.ledger.snapshot();
  const ratio = poolUsedRatio(pool);
  const pct = Math.round(ratio * 100);
  const warn = ratio >= POOL_WARN_RATIO
    ? `（场预算已用 ${pct}%，请尽快收尾，不要再派新活）`
    : "";
  const usedPct = ratio > 0 ? ` · pool used ${pct}%` : "";
  /* 池余额也要报：主 Agent 靠它判断「还能不能再派一个」，而不是撞到拒绝才知道。 */
  return `budget: turns ${turns} · context ${used}/${compactTokens(record.contextBudget)} tokens${tier} · pool ${compactTokens(pool.remaining)}/${compactTokens(pool.cap)} left${usedPct}${warn}`;
}

/** 把这一位没用掉的预留退回池子。幂等：退完把 reserved 归零。 */
function releaseBudget(record: SubagentRecord): void {
  if (record.reserved <= 0) return;
  record.ledger.release(record.reserved);
  record.reserved = 0;
}

/** 流式推送节流：120ms 一帧，与主 Agent 的 activity 一致（500ms 肉眼能看出台阶）。 */
const STREAM_PUSH_MS = 120;
/** 只推末尾这么多字：完整正文落定后由黑板回帖给出。 */
const STREAM_TAIL_CHARS = 1_200;

/** 取当前已有的正文（累计），只留末尾一段；取不到返回空串。 */
function streamingTailOf(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return "";
  const text = content
    .filter((part): part is { type: "text"; text: string } =>
      Boolean(part) && typeof part === "object" &&
      (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("\n")
    .trim();
  return text.length <= STREAM_TAIL_CHARS ? text : text.slice(-STREAM_TAIL_CHARS);
}

function snapshotView(record: SubagentRecord): SubagentView {
  const view = record.view;
  return {
    ...view,
    durationMs: Math.max(0, (view.endedAt ?? Date.now()) - view.startedAt),
    toolCalls: view.toolCalls.map((call) => ({ ...call })),
    budget: {
      contextTokens: record.contextBudget,
      maxTurns: record.maxTurns,
      ...(record.budgetTier ? { tier: record.budgetTier } : {}),
      ...(record.contextTokens === null ? {} : { usedTokens: record.contextTokens }),
      turns: record.assistantTurns,
    },
  };
}

/**
 * 列表顺序 = 面板顺序：**运行中的永远在最上面**，其余按开始时间倒序。
 * 只按 startedAt 排会让"刚拉起的那个"被并发启动的旧任务挤下去。
 */
export function listSubagents(): SubagentView[] {
  return [...records.values()]
    .map(snapshotView)
    .sort((a, b) => {
      const runningRank = (view: SubagentView) => (view.status === "running" ? 0 : 1);
      const rank = runningRank(a) - runningRank(b);
      if (rank !== 0) return rank;
      return b.startedAt - a.startedAt;
    });
}

export function stopSubagent(id: string): boolean {
  const record = records.get(id);
  if (!record || record.view.status !== "running") return false;
  record.abort.abort();
  void record.session?.abort().catch(() => undefined);
  return true;
}

/** Test hook: drop every record without touching running sessions. */
export function resetSubagentsForTest(): void {
  records.clear();
  /* 账本一起清：留着会让下一个用例凭空继承上一个用例的已花额度。 */
  ledgers.clear();
}

export async function stopAllSubagents(): Promise<void> {
  const running = [...records.values()].filter((record) => record.view.status === "running");
  for (const record of running) {
    record.abort.abort();
    await record.session?.abort().catch(() => undefined);
  }
}

/**
 * 收尾回收。
 *
 * 两条路分开走，因为「看得见」和「占内存」不是一回事：
 *  - **驻留观察**（resident，或还有人没读过的）保留完整明细，但数量封顶。
 *  - 其余终态记录先在原地压成摘要（reclaimed），明细放掉；再从摘要里淘汰最老的。
 *
 * 直接 records.delete 会让面板上那一条凭空消失 —— 人刚派出去的活跑完了却查不到结论，
 * 比内存涨一点难受得多。所以回收的第一动作是瘦身，不是消失。
 */
function pruneFinished(): void {
  const finished = [...records.values()]
    .filter((record) => record.view.status !== "running")
    .sort((a, b) => (a.view.endedAt ?? 0) - (b.view.endedAt ?? 0));

  const kept = finished.filter((record) => record.view.resident);
  const plain = finished.filter((record) => !record.view.resident);

  /* 驻留的也不许无限攒：超过上限后最老的自动失去驻留资格。 */
  while (kept.length > MAX_RESIDENT) {
    const oldest = kept.shift();
    if (oldest) oldest.view.resident = false;
  }

  /* 非驻留的：先放明细（输出/工具/思考/用量），留下能解释「它做过什么」的最小摘要。 */
  let trimmed = 0;
  for (const record of plain) {
    if (trimmed >= MAX_FINISHED) break;
    const wasReclaimed = record.view.reclaimed === true;
    trimRecord(record);
    if (!wasReclaimed) trimmed += 1;
  }

  /* 摘要也按上限淘汰：这时才真的从 Map 里删。 */
  const summaries = plain.filter((record) => record.view.reclaimed !== true);
  while (summaries.length > MAX_SUMMARIES) {
    const oldest = summaries.shift();
    if (oldest) records.delete(oldest.view.id);
  }
}

/**
 * 放掉明细，留摘要。
 *
 * 保留 output/error/verification 的**结论**（人要看的就这些），
 * 丢掉的是可以重新跑一遍得到的或已经没人会读的：逐条工具调用、思考正文、实时输出尾巴。
 */
function trimRecord(record: SubagentRecord): void {
  const view = record.view;
  if (view.reclaimed) return;
  view.reclaimed = true;
  /* 输出留头尾各一段：结论通常在最前面，失败原因通常在最后面。 */
  view.output = clipMiddle(view.output, RECLAIM_OUTPUT_CHARS);
  view.toolCalls = [];
  view.thoughts = undefined;
  record.lastAssistantText = "";
  /* 会话已经 dispose 过；这里再确认一次，防止异常路径漏掉。 */
  try {
    record.session?.dispose();
  } catch {
    /* already gone */
  }
  record.session = null;
}

/** 保留首尾，中间用一行省略号接上：结论在前，报错在后。 */
function clipMiddle(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const head = Math.floor(budget * 0.6);
  const tail = budget - head;
  return text.slice(0, head) + "\n…（回收时截断 " + (text.length - budget) + " 字）…\n" + text.slice(-tail);
}

/**
 * 释放一条记录的运行期资源。终态记录调它即可回收；运行中的记录拒绝（返回 false），
 * 免得把还在跑的会话关掉。
 */
export function reclaimSubagent(id: string): boolean {
  const record = records.get(id);
  if (!record || record.view.status === "running") return false;
  trimRecord(record);
  notify();
  return true;
}

/** 标记驻留观察：父 Agent 或人明确要留着这一位才用的，只有它能挡住回收。 */
export function setSubagentResident(id: string, resident: boolean): boolean {
  const record = records.get(id);
  if (!record) return false;
  record.view.resident = resident;
  if (!resident && record.view.status !== "running" && record.view.reclaimed) {
    /* 解除驻留且已瘦身：没什么可做的，下次 prune 会淘汰它。 */
  }
  notify();
  return true;
}

function runningCount(): number {
  return [...records.values()].filter((record) => record.view.status === "running").length;
}

/** 这个会话自己是子 Agent 吗：是就处在第 1 层，否则是主 Agent（0）。 */
function depthOf(sessionId: string): number {
  for (const record of records.values()) {
    if (record.view.id === sessionId) return 1;
  }
  return 0;
}

/**
 * 这个会话此刻还有几个下游在跑。
 *
 * 只数 running：名额是并发上限，不是终身配额 —— 跑完的子 Agent 不该占着位子，
 * 否则连续派两轮活就会撞到上限。
 */
function childrenOf(parentSessionId: string): number {
  let count = 0;
  for (const record of records.values()) {
    if (record.view.parentSessionId === parentSessionId && record.view.status === "running") count += 1;
  }
  return count;
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      Boolean(block) && typeof block === "object" && (block as { type?: string }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function lastAssistantText(entries: unknown[]): string {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as { type?: string; message?: { role?: string; content?: unknown } } | null;
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const text = textOfContent(entry.message.content).trim();
    if (text) return text;
  }
  return "";
}

function toolDetail(name: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const values = args as Record<string, unknown>;
  const raw = name === "bash" || name === "powershell"
    ? values.command
    : values.path ?? values.file_path ?? values.pattern ?? values.query;
  if (typeof raw !== "string") return undefined;
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 500) : undefined;
}

/**
 * 「最后一次有效动作」：回给主 Agent 的诊断锚点。
 *
 * 只看**算作进展**的工具（read / grep / bash / edit…）—— 元动作（tool_search、
 * spawn_agent 之类）不改变对任务的理解，拿它当"最后动作"会误导主 Agent。
 */
function lastEffectiveAction(calls: SubagentToolCallView[]): string | null {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (!isProgressTool(call.name)) continue;
    const detail = call.detail ? ` ${call.detail}` : "";
    const state = call.status === "ok" ? "ok" : call.status === "error" ? "error" : "running";
    return `${call.name}${detail}（${state}）`;
  }
  return null;
}

/**
 * 已落定的改动文件（续派交接单要用）：只认真正写盘的 edit / write / apply_patch，
 * 且状态必须是 ok —— 失败的写入不能算「已改」，否则主 Agent 会误判进度。
 */
function changedFilesOf(calls: SubagentToolCallView[]): string[] {
  const seen = new Set<string>();
  for (const call of calls) {
    if (call.name !== "edit" && call.name !== "write" && call.name !== "apply_patch") continue;
    if (call.status !== "ok") continue;
    const path = call.detail?.trim();
    if (path) seen.add(path);
  }
  return [...seen];
}

function appendOutput(record: SubagentRecord, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const combined = record.view.output ? `${record.view.output}\n\n${trimmed}` : trimmed;
  record.view.output = combined.length > MAX_OUTPUT_CHARS
    ? `…${combined.slice(-MAX_OUTPUT_CHARS)}`
    : combined;
}

/**
 * 子 Agent 的 system prompt：文本本体在 `subagent-prompt.ts`（单一事实来源，
 * 对照实验要逐字节复现旧文本）。`PIFORGE_SUBAGENT_PROMPT=legacy` 可回退旧口径。
 */
function childSystemPrompt(
  cwd: string,
  grants: ResolvedChildTools,
  turnBudget: number | null,
  variant: SubagentPromptVariant = resolveSubagentPromptVariant().variant,
): string {
  return buildSubagentSystemPrompt({
    cwd,
    toolSummary: childToolSummary(grants.tools, grants.denied),
    variant,
    role: "subagent",
    turnBudget,
  });
}

/** 取当前分支里的对话消息：续跑靠它把上下文带到下一轮（工具结果等其他条目跳过）。 */
function branchMessages(manager: SessionManager): unknown[] {
  const messages: unknown[] = [];
  for (const entry of manager.getBranch()) {
    if (entry.type !== "message") continue;
    const message = (entry as { message?: unknown }).message;
    if (message) messages.push(message);
  }
  return messages;
}

/**
 * 席位工卡上的 model 写法是 "provider/modelId"（与模型下拉、/api/models 同一套）。
 *
 * 解析不出来就当没配：工卡写错一个型号，不该让整次派活失败 —— 席位上工比"严格校验"
 * 更重要，派活方显式传的 input.model 永远排在它前面。
 */
function seatModelFrom(
  runtime: { getModel: (provider: string, modelId: string) => Model<string> | undefined },
  spec?: string,
): Model<string> | undefined {
  const raw = spec?.trim();
  if (!raw) return undefined;
  const cut = raw.indexOf("/");
  if (cut <= 0 || cut === raw.length - 1) return undefined;
  try {
    return runtime.getModel(raw.slice(0, cut), raw.slice(cut + 1));
  } catch {
    return undefined;
  }
}

export interface SpawnSubagentInput {
  name: string;
  task: string;
  cwd: string;
  parentSessionId: string;
  model?: Model<string>;
  thinkingLevel?: ThinkingLevel;
  signal?: AbortSignal;
  /** 父 Agent 显式要求的工具（按需放开，取并集）。 */
  tools?: string[];
  /** 父 Agent 当前 activeTools：默认继承，不再"只读阉割"。 */
  parentActiveTools?: string[];
  /**
   * 父 Agent 的能力表（skill / MCP）。席位招募的子 Agent 继承它 ——
   * "席位自己招募的人也具备同样的本事"这条产品决定就在这里落地。
   */
  parentCapabilities?: readonly CapabilityGrant[];
  /**
   * 运行期授予（黑板上的 grant 记录，已解析）。优先级最高，撤销能压过席位预设：
   * 主 Agent 临时收走的权限，不该被子 Agent 的席位预设又加回来。
   */
  grantedCapabilities?: readonly CapabilityGrant[];
  /** 运行时全量工具注册表（不是存根目录）。 */
  availableTools?: string[];
  /**
   * 续跑用的历史消息（fabric 会话快照）：灌进新会话，这一轮就是「接着说」。
   * 空 = 全新会话。
   */
  history?: readonly unknown[];
  /**
   * 轮数上限覆盖。null = 无硬上限（跨机长任务）：
   * 这时只剩空转阀（连续 5 轮无可观测动作）+ 超时兜底，必须配合足够大的 timeoutMs。
   */
  maxTurns?: number | null;
  /** 超时覆盖：跨机任务必须 >= 派活方 deadline，否则长任务必被 15 分钟误杀。 */
  timeoutMs?: number;
  /** 上下文预算覆盖（最高优先级；不给就按 plan 自动估，见 subagent-budget.ts）。 */
  contextBudgetTokens?: number;
  /** 回应黑板 `request:people` 申请：填该条目的 seq，Host 用申请里的 `budget:` 当本次下游预算（显式 contextBudgetTokens 仍优先）。 */
  requestSeq?: number;
  /** 计划形状：显式预算缺失时用它估档（steps 越多、文件越多，给的窗口越大）。 */
  plan?: TaskPlanShape;
  /** 当前模型窗口（派活方知道就传，不知道按 200k 兜底）。 */
  windowTokens?: number;
  /**
   * 工作区隔离。缺省：子 agent 拿到 write/edit/bash 时用 `worktree`（每个子 agent
   * 一份独立工作树），否则 `shared`。并行改文件必须隔离，否则兄弟之间互相覆盖。
   */
  isolate?: "worktree" | "shared";
  /**
   * 续派：复用上一轮 `keepWorktree` 留下的工作树（绝对路径，来自上一轮回包的
   * `[worktree kept at ...]`）。复用成功后不需要 apply 任何补丁。
   */
  reuseWorktree?: string;
  /**
   * 收尾时保留工作树（默认收完就删）。回包里会写 `[worktree kept at <path>]`，
   * 主 Agent 拿这个路径续派即可。
   */
  keepWorktree?: boolean;
  /**
   * 进度回调：只在真实事件上触发（第几轮、正在跑哪个工具）。
   * 跨机派活用它把远端干活的进度推回发起方，不做任何猜测性上报。
   */
  onProgress?: (note: {
    code: string;
    params?: Record<string, string | number>;
    text: string;
  }) => void;
}

export interface SpawnSubagentResult {
  agent: SubagentView;
  ok: boolean;
  text: string;
  error?: string;
  /** 本轮结束时的对话消息快照：续跑把它带回下一轮。 */
  messages?: unknown[];
}

/** 工具结果 → 面板终端块用的有界摘录。 */
function toolResultExcerpt(result: unknown): string | undefined {
  const text =
    typeof result === "string"
      ? result
      : Array.isArray(result)
        ? result
            .map((part) =>
              part && typeof part === "object" && "text" in part
                ? String((part as { text?: unknown }).text ?? "")
                : "",
            )
            .join("\n")
        : "";
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, 1_500) : undefined;
}

type ChildResourceLoaderInstance = InstanceType<typeof DefaultResourceLoader>;
const childLoaders = new Map<string, Promise<ChildResourceLoaderInstance>>();
const CHILD_LOADER_CACHE_MAX = 8;

/**
 * 子 Agent 的轻装资源装载器（带缓存）。
 *
 * 它是 noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles 的装载器，
 * reload 之后只承载一份 systemPrompt —— 没有会话级状态，只有
 * (agentDir, cwd, 工具清单) 三个键。实测每次 reload 30–60ms（scripts/bench-subagent-start.mjs），
 * 四个席位并行 spawn 就是四次纯浪费；按这三个键缓存，第二次起只剩查表。
 */
function childResourceLoader(
  agentDir: string,
  cwd: string,
  grants: ResolvedChildTools,
  turnBudget: number | null,
): Promise<ChildResourceLoaderInstance> {
  /** 键里必须带 turnBudget：不同轮数预算的 systemPrompt 文本不同，缓存串味等于给了错的预算。 */
  const key = [agentDir, cwd, grants.tools.join(","), grants.denied.join(","), "turns:" + (turnBudget ?? "none")].join("|");
  const hit = childLoaders.get(key);
  if (hit) return hit;
  const task = (async () => {
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      /**
       * 子 Agent 的唯一一个 inline extension：工具输出闸门（见 subagent-output-guard.ts）。
       * noExtensions 只禁磁盘扩展，inline 的照常加载 —— 这是「隔离环境里也要有护栏」。
       */
      extensionFactories: [createOutputGuardExtension()],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: childSystemPrompt(cwd, grants, turnBudget),
    });
    await loader.reload();
    return loader;
  })();
  childLoaders.set(key, task);
  if (childLoaders.size > CHILD_LOADER_CACHE_MAX) {
    const oldest = childLoaders.keys().next().value;
    if (oldest !== undefined && oldest !== key) childLoaders.delete(oldest);
  }
  void task.catch(() => {
    /* 失败不缓存：下一轮 spawn 重新装一次，而不是永远拿到一个坏 promise。 */
    if (childLoaders.get(key) === task) childLoaders.delete(key);
  });
  return task;
}

/**
 * 黑板 `request:people` 申请里声明的下游上下文预算（refs 的 `budget:`）。
 * 没给 requestSeq 或申请里没写 budget 时返回 null；指向不存在的条目就报错，不静默忽略。
 */
function requestBudgetOfBoard(input: SpawnSubagentInput): number | null {
  if (input.requestSeq === undefined) return null;
  const seq = input.requestSeq;
  if (!Number.isInteger(seq) || seq <= 0) throw new SubagentError("requestSeq 非法：" + String(seq));
  const board = getCollabBoard(getAgentDir(), input.parentSessionId);
  const page = board.read({ since: 0, limit: BOARD_MAX_ENTRIES });
  const entry = page.entries.find((item) => item.seq === seq);
  if (!entry) throw new SubagentError("黑板里找不到 seq=" + seq + " 的条目，requestSeq 必须指向本会话的 request:people 申请");
  const request = peopleRequestOf(entry);
  if (!request) throw new SubagentError("seq=" + seq + " 不是 request:people 申请条目");
  return request.budget;
}

export async function spawnSubagent(input: SpawnSubagentInput): Promise<SpawnSubagentResult> {
  const name = input.name?.trim();
  const task = input.task?.trim();
  if (!name) throw new SubagentError("name is required");
  if (!task) throw new SubagentError("taskPrompt is required");
  if (input.signal?.aborted) throw new SubagentError("The parent turn was aborted");
  /** 下游预算：显式 contextBudgetTokens 优先，黑板申请的 budget: 兜底（同样进 20% 配额闸）。 */
  const requestedBudget = input.contextBudgetTokens ?? requestBudgetOfBoard(input) ?? undefined;
  /**
   * 工具授权：缺权限的请求**在这里**就抛出去（spawn_agent 会把它变成工具错误），
   * 子 Agent 不会带着残缺工具跑到熔断再报「我没法执行」。
   */
  /**
   * 席位子 Agent 不继承主 Agent 的整包工具（见 resolveChildTools.inheritParent）：
   * 名字在团队席位表里就按"席位模式"授权 —— 固定四个核心工具 + 父 Agent 点名的，
   * 剩下的由席位自己的任务书决定要不要再提。
   */
  const seat = seatFor(name, input.cwd);
  /**
   * 技能 / MCP：席位预设 + 父级继承（见 seat-capabilities.ts）。
   *
   * 之前这里只算工具，TeamSeat 上写着的 skills/mcp 完全没人读 —— 面板印着
   * "S2 M1"，派出去的子 Agent 实际一个技能都没有。现在算出来，写进任务书：
   * SDK 只能通过 prompt 文本与工具清单影响子 Agent，技能要在任务书里点名，
   * 它才知道自己该用哪套打法（详见 seatBriefing 的注释）。
   */
  const capabilities = resolveCapabilities({
    name,
    ...(seat ? { seat } : {}),
    ...(input.parentCapabilities ? { parent: input.parentCapabilities } : {}),
    ...(input.grantedCapabilities ? { granted: input.grantedCapabilities } : {}),
  });
  const grants = resolveChildTools({
    name,
    requested: input.tools,
    parentActive: input.parentActiveTools,
    inheritParent: !seat,
    available: input.availableTools && input.availableTools.length > 0
      ? input.availableTools
      : DEFAULT_CHILD_TOOLS,
  });
  /**
   * 派生配额：硬上限内直接放行，不排队等谁批。
   *
   * depth 用它自己是不是某个子 Agent 记录来判断（席位 = 1，主 Agent = 0），
   * siblings 数它已经拥有的下游 —— 两者都不需要额外的登记表。
   */
  const capacity = checkDelegationCapacity({
    depth: depthOf(input.parentSessionId),
    siblings: childrenOf(input.parentSessionId),
    ...(requestedBudget ? { requestedBudget } : {}),
  });
  if (!capacity.ok) {
    /**
     * 拒绝要留痕，而且要留到看得见的地方。
     *
     * 只抛给模型的话，面板上那个申请者会永远在琥珀脉冲地"等人手"，而配额其实
     * 早就满了 —— 人既看不到拒绝原因，也没有理由去改申请。所以写一条黑板事实，
     * 由前端把角标从「等人手」换成「配额已满」。
     */
    try {
      getCollabBoard(getAgentDir(), input.parentSessionId).post({
        author: { id: input.parentSessionId, name: "Director", role: "parent" },
        kind: "note",
        text: capacity.detail ?? "Delegation capacity exceeded",
        summary: "配额已满 · 派活被拒",
        refs: ["quota:denied", "reason:" + (capacity.reason ?? "unknown")],
      });
    } catch {
      /* 黑板写不进去不该把"拒绝"本身变成别的错误：能力面已经拦住了。 */
    }
    throw new SubagentError(capacity.detail ?? "Delegation capacity exceeded");
  }

  if (runningCount() >= MAX_RUNNING) {
    throw new SubagentError(
      `Too many sub-agents are already running (limit ${MAX_RUNNING}). Wait for one to finish or split the work into fewer tasks.`,
    );
  }
  pruneFinished();

  const id = `subagent-${randomUUID().slice(0, 12)}`;
  const abort = new AbortController();
  /**
   * 工作区：能干活的子 agent（write/edit/bash）默认拿一份独立 git worktree。
   * 隔离失败会在 workspace.note 里说明原因，并退回父目录继续跑 —— 不因为
   * 「没有 git」就把整个任务拒掉。
   */
  const writeCapable = grants.tools.some((tool) => tool === "write" || tool === "edit" || tool === "bash");
  /** 收尾时填充：working tree 里的改动（unified diff），随报告回传父 agent。 */
  let worktreePatch = "";
  /** 子会话 id（建会话后才知道）：收尾时据此解除黑板映射。 */
  let childSessionId = "";
  /** 轮数上限：可配置（默认 12）+ 空转阀（连续 5 轮无进展）优先。 */
  const turnLimit = resolveSubagentMaxTurns(process.env);
  /**
   * 上下文预算：显式 > 环境变量 > 按计划自动估（见 subagent-budget.ts）。
   * 会话总额度不够就直接拒绝派活 —— 让主 Agent 收到一句人话，而不是子 Agent
   * 跑两轮被熔断、看起来像「模型不行」。
   */
  /**
   * 池化：余额 = cap 减 已花 减 已预留。扣除预留是关键 —— 同一轮里并发派活的两个
   * 子 Agent 都只看「已花」的话，会各自以为全额可用，一起超卖同一笔余额。
   */
  const ledger = ledgerFor(input.parentSessionId, input.windowTokens ?? null);
  const poolBefore = ledger.snapshot();
  const spawnBudget = resolveSubagentBudget({
    explicitTokens: requestedBudget ?? null,
    plan: input.plan ?? null,
    windowTokens: input.windowTokens ?? null,
    sessionSpentTokens: poolBefore.spent,
    sessionReservedTokens: poolBefore.reserved,
    env: process.env,
  });
  if (spawnBudget.exhausted) throw new SubagentError(spawnBudget.reason);
  const timeoutMs = input.timeoutMs ?? SUBAGENT_TIMEOUT_MS;
  const record: SubagentRecord = {
    view: {
      id,
      name,
      task,
      parentSessionId: input.parentSessionId,
      cwd: input.cwd,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      durationMs: 0,
      output: "",
      toolCalls: [],
    },
    session: null,
    abort,
    timedOut: false,
    lastAssistantText: "",
    assistantTurns: 0,
    contextTokens: null,
    contextCompacted: false,
    maxTurns: resolveSpawnMaxTurns({
      explicit: input.maxTurns,
      plan: input.plan ?? null,
      tierDefault: spawnBudget.maxTurns,
      envTurns: turnLimit.source === "env" ? turnLimit.maxTurns : null,
    }),
    contextBudget: spawnBudget.tokens,
    budgetTier: spawnBudget.tier,
    streamPushedAt: 0,
    ledger,
    reserved: spawnBudget.tokens,
    settledTokens: 0,
    guardTrip: null,
    usage: { input: 0, cacheRead: 0, output: 0, cost: 0 },
    progress: initialProgressState(),
    progressThisTurn: false,
  };
  /* 预留要在 record 建好之后立刻落账：此刻起这笔额度就不能再借给别人。 */
  ledger.reserve(spawnBudget.tokens);
  records.set(id, record);
  /**
   * 先登记 record 再开工作区：并发上限是靠「已登记的 record 数」判的，一旦把
   * await 插到 records.set 之前，5 个并行 spawn 会同时看到 0 在跑 → 上限失效。
   * 代价是面板卡片先以父 cwd 出现，随后被覆盖成真实工作树路径。
   */
  const workspace: ChildWorkspace = await openChildWorkspace({
    cwd: input.cwd,
    id,
    isolate: input.isolate ?? (writeCapable ? "worktree" : "shared"),
    ...(input.reuseWorktree ? { reusePath: input.reuseWorktree } : {}),
  });
  const workCwd = workspace.cwd;
  record.view.cwd = workCwd;
  /** 交付清单两条记录共用的锚点（声明 task / 收口 artifact）。 */
  const deliveryRef = deliveryRefFor(record.view.id);
  notify({ type: "subagent_started", agent: snapshotView(record), timestamp: Date.now() });

  /**
   * 一开场就在父会话黑板上留一行：左栏是「谁在干活」的时间轴，只写结束那一条，
   * 人会以为整轮都是主 Agent 自己做的。正文压成一行，全文不上板 —— 过程看工具行。
   *
   * 声明顺序（踩过的坑，别再换）：先 claim（开场），**后** task（交付清单声明）。
   * 反过来时，claim 的正文是任务书第 1 行（"你是协作面板的「Coder」席位…"），
   * 黑板镜像那一侧会把它当成"这一轮的最终回答"去覆盖 task 行 —— 面板上就出现
   * 「Coder · 你是协作面板的「Coder」席位（实现 · 改造）。」这种没有活的清单。
   */
  try {
    const board = getCollabBoard(getAgentDir(), input.parentSessionId);
    board.post({
      author: { id: record.view.id, name: record.view.name, role: "subagent" },
      kind: "claim",
      text: summarize(task, 60),
      summary: "开始 · " + summarize(task, 28),
      refs: ["subagent:" + record.view.id],
    });
    /**
     * 交付清单的一行（Director 卡片的 dir-grid）：声明固定用 task:<id>，
     * 收口用同 ref 的 artifact —— 前端 model.ts 只认这两条约定。
     * 顺序不能换：先声明后收口，否则这一行永远停在未完成。
     */
    board.post({
      author: { id: record.view.id, name: record.view.name, role: "subagent" },
      kind: "task",
      text: record.view.name + " · " + summarize(task, 32),
      summary: summarize(task, 32),
      refs: [deliveryRef, ...(seat ? ["seat:" + seat.id] : [])],
    });
  } catch {
    /* 写板失败不影响子 Agent 启动 */
  }

  const onParentAbort = () => {
    abort.abort();
    void record.session?.abort().catch(() => undefined);
  };
  input.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    record.timedOut = true;
    abort.abort();
    void record.session?.abort().catch(() => undefined);
  }, timeoutMs);
  timer.unref?.();

  let unsubscribe: (() => void) | null = null;
  let ok = false;
  let finalText = "";
  let finalMessages: unknown[] = [];
  try {
    const agentDir = getAgentDir();
    /**
     * 约束 3：子 Agent 的会话**必须是隔离的**。
     * 现状是 `SessionManager.inMemory()`（不落盘）；`PIFORGE_SESSION_DIR` 一旦被设置，
     * 只会用于需要落盘的实验/工具，并在这里被守卫一次 —— 指向共享 `sessions/` 就拒绝。
     */
    const isolation = resolveChildSessionDir(process.env, join(agentDir, "sessions"));
    if (process.env.PIFORGE_DEBUG_SUBAGENT === "1") {
      console.log(`[subagent] session isolation: ${isolation.reason}`);
    }
    const resourceLoader = await childResourceLoader(agentDir, workCwd, grants, record.maxTurns);

    const runtime = await getSharedAuxRuntime();
    /**
     * 续跑的关键一步：**先**把上一轮的消息写进 session manager，再建会话。
     * 顺序反了（先建会话后 append）在部分实现里会让新消息拿不到这些历史。
     */
    const sessionManager = SessionManager.inMemory(workCwd);
    /** 每次 message_end 把大工具输出搬到磁盘（3 轮上限下收益小，但同一条通路必须有覆盖）。 */
    const contextPager = createContextPager({
      sessionManager,
      onError: (error) => console.error("[subagent] context paging failed", error),
    });
    /** 图片同理：子会话里收到的图（协作派发带过来的）也只留最近几轮的真图。 */
    const imageHistory = createImageHistoryPass(sessionManager, {
      onError: (error) => console.error("[subagent] image history trim failed", error),
    });
    for (const message of input.history ?? []) {
      if (!message || typeof message !== "object") continue;
      sessionManager.appendMessage(message as Parameters<typeof sessionManager.appendMessage>[0]);
    }
    /** 席位工卡的默认模型：派活方显式给的优先，工卡只当缺省值。 */
    const seatModel = input.model ?? seatModelFrom(runtime, seat?.model);
    const { session } = await createHostAgentSession({
      cwd: workCwd,
      agentDir,
      modelRuntime: runtime,
      sessionManager,
      resourceLoader,
      ...(seatModel ? { model: seatModel } : {}),
      ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      tools: grants.tools,
    });
    record.session = session;
    /** 子会话 id 要在解绑时复用，先在本地留一份。 */
    childSessionId = sessionManager.getSessionId();
    /**
     * 黑板接线：子会话的写入落到**父会话**那块黑板上，作者身份保留自己的名字。
     * 少了这一行，四个并行子 agent 会各写一份自己的黑板 —— 看着在协作，其实互相瞎。
     */
    bindBoardScope(childSessionId, {
      root: input.parentSessionId,
      role: "subagent",
      name: input.name,
    });

    /**
     * 进度上报的进程内节流（300ms）：跨机还有 dispatcher 的 2 秒节流，
     * 这里只负责别把流式 delta 原样往回调里灌。
     */
    let lastProgressAt = 0;
    const reportProgress = (note: {
      code: string;
      params?: Record<string, string | number>;
      text: string;
    }) => {
      const now = Date.now();
      if (now - lastProgressAt < 300) return;
      lastProgressAt = now;
      input.onProgress?.(note);
    };
    unsubscribe = session.subscribe((event) => {
      if (event.type === "message_end") {
        contextPager.afterTurn();
        imageHistory.pass();
      }
      /**
       * 本轮第一次开口的时刻（思考耗时的起点）。
       *
       * 与 session-activity 同一口径：取"这轮开始说话"，不取上一次工具结束 ——
       * 后者会把等工具的墙钟时间算进思考时长里。message_end 用它算 ms，然后清掉。
       */
      if (event.type === "message_update" && record.turnStartedAt === undefined
          && (streamingTailOf(event.message) || thinkingTextOf(event.message))) {
        record.turnStartedAt = Date.now();
      }
      if (event.type === "message_update") {
        // 流式回答：给出「第几轮 + 已输出多少字」，比只报「第 N 轮」细一档又不刷屏。
        const chars = assistantTextLength(event.message);
        if (chars > 0) {
          reportProgress({
            code: "turn_text",
            params: { turn: record.assistantTurns + 1, chars },
            text: `第 ${record.assistantTurns + 1} 轮回答中 · 已输出 ${chars} 字`,
          });
          /**
           * 进行中正文：每 500ms 最多推一次末尾 1.2k 字。左栏据此画子 Agent 的
           * 「进行中气泡」——以前子 Agent 只在收尾回帖时才在流水里出现，
           * 中途几分钟里它在写什么，面板上完全看不见。
           */
          const tail = streamingTailOf(event.message);
          if (tail && Date.now() - record.streamPushedAt >= STREAM_PUSH_MS) {
            record.streamPushedAt = Date.now();
            record.view.streaming = tail;
            notify();
          }
        }
        return;
      }
      if (event.type === "tool_execution_update") {
        const name = typeof event.toolName === "string" && event.toolName ? event.toolName : "tool";
        reportProgress({ code: "tool_emit", params: { tool: name }, text: `正在 ${name} 输出中` });
        return;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        /** 即将收尾的第几轮（1 起）；判据见 agent-guards.checkTurnBudget。 */
        const nextTurn = record.assistantTurns + 1;
        reportProgress({ code: "turn_start", params: { turn: nextTurn }, text: `第 ${nextTurn} 轮` });
        record.assistantTurns = nextTurn;
        /** 采集：累计用量（成本/输出 token 在面板与对照实验里都要用）。 */
        const usage = event.message.usage;
        if (usage) {
          record.usage = {
            input: record.usage.input + (usage.input ?? 0),
            cacheRead: record.usage.cacheRead + (usage.cacheRead ?? 0),
            output: record.usage.output + (usage.output ?? 0),
            cost: record.usage.cost + (usage.cost?.total ?? 0),
          };
        }
        /**
         * 账本结算：只结算增量（record.usage 是累计量）。cacheRead 也要算 ——
         * 它是重发历史的真实成本，漏掉它会让「池子还有余额」比实际乐观一倍。
         */
        const billed = record.usage.input + record.usage.cacheRead + record.usage.output;
        if (billed > record.settledTokens) {
          record.ledger.settle(billed - record.settledTokens);
          record.settledTokens = billed;
        }
        /**
         * 约束 4：「无进展」按**可观测事件**判定（读了文件 / 跑了命令 / 改了代码），
         * 不是"这一轮没给结论"。探索性任务前几轮只读代码不该被误杀。
         *
         * 顺序：空转阀 **先**于轮数上限检查 —— 轮数上限（默认 6）刻意高于空转阈值（5），
         * 否则轮数先触发，空转保护永远轮不到生效（实测过的旧 bug）。
         */
        record.progress = advanceProgress(record.progress, record.progressThisTurn);
        record.progressThisTurn = false;
        const progressBudget = checkProgressBudget(record.progress);
        if (progressBudget.stop) {
          record.guardTrip = record.guardTrip ?? "progress";
          record.view.error = guardFailureText("progress", progressBudget.reason ?? "空转");
          abort.abort();
          void session.abort().catch(() => undefined);
          notify({
            type: "subagent_output",
            id: record.view.id,
            name: record.view.name,
            text: record.view.error,
            timestamp: Date.now(),
          });
          return;
        }

        /* 口径见 agent-guards.billedContextTokens：cacheRead 不算进熔断（它已缓存、单价 1/10）。 */
        const contextTokens = billedContextTokens(usage) ?? record.contextTokens;
        record.contextTokens = contextTokens ?? null;
        // 没显式给预算时用统一默认（PIFORGE_SUBAGENT_CONTEXT_TOKENS，默认 24k）：
        // 之前这里传 undefined 就走死常量，环境变量管不到真正在跑的子 agent。
        const breach = checkContextBreaker(record.contextTokens, record.contextBudget, {
          compacted: record.contextCompacted,
        });
        if (breach.state !== "ok") {
          /**
           * 超预算**先压缩**，不是先中止：终止点原本落在最贵的时刻，前面的上下文
           * 已经付过钱，直接丢弃等于全损。急救压缩把阈值降一档重扫一遍，
           * 压出东西就继续；压不动（或压过还超）才是真熔断。
           */
          const moved = record.contextCompacted ? null : contextPager.compactNow();
          record.contextCompacted = true;
          if (moved && moved.refs.length > 0) {
            reportProgress({
              code: "context_compact",
              params: { moved: moved.refs.length, chars: moved.bytes },
              text: `外置 ${moved.refs.length} 段大输出后继续`,
            });
            return;
          }
          /*
           * 压不动 ≠ 该杀。`compactNow()` 返回空有两种原因：一是真的没东西可外置，
           * 二是外置了但阈值仍然超。前者只是"上下文长"，继续跑完全可能正常收口；
           * 只有连续两轮都压不出东西、且用量**还在涨**，才把它当成死循环停掉。
           * 以前第一次压不动就 abort，等于把「长」当成「坏」。
           */
          record.contextFlatTurns = (record.contextFlatTurns ?? 0) + 1;
          const stillRising = breach.tokens > (record.contextPrevTokens ?? 0);
          record.contextPrevTokens = breach.tokens;
          if (record.contextFlatTurns < 2 || !stillRising) {
            reportProgress({
              code: "context_over_budget",
              params: { used: breach.tokens, limit: breach.limit },
              text: `上下文 ${breach.tokens} 超 ${breach.limit}，无可外置内容，继续跑（第 ${record.contextFlatTurns} 次）`,
            });
            return;
          }
          record.guardTrip = "context";
          record.view.error = guardFailureText("context", breach.reason ?? "上下文超限");
          abort.abort();
          void session.abort().catch(() => undefined);
          notify({ type: "subagent_output", id: record.view.id, name: record.view.name, text: record.view.error, timestamp: Date.now() });
          return;
        }

        /**
         * 省钱阀门一：轮数上限（默认 6，可配），**最后**检查。
         * 触达后也先中断（不把上下文无限拉长），但回包走 need_help 报告，不静默 abort。
         */
        const budget = checkTurnBudget(nextTurn, record.maxTurns);
        if (budget.state === "grace") {
          /* 预算用满后的收口轮：放行但明确告知，只够写结论，不够开新工作。 */
          reportProgress({
            code: "turn_grace",
            params: { turn: nextTurn, maxTurns: record.maxTurns ?? "none", grace: budget.graceTurns ?? 0 },
            text: budget.reason ?? `缓冲轮 ${nextTurn}`,
          });
        }
        if (!budget.allowed) {
          record.guardTrip = "turns";
          record.view.error = guardFailureText("turns", budget.reason ?? "超过轮数上限");
          abort.abort();
          void session.abort().catch(() => undefined);
          notify({ type: "subagent_output", id: record.view.id, name: record.view.name, text: record.view.error, timestamp: Date.now() });
          return;
        }
        /* 这一轮正文已落定：撤掉半截的进行中气泡，交给正式回帖。 */
        record.view.streaming = undefined;
        const text = textOfContent(event.message.content);
        record.lastAssistantText = text.trim() || record.lastAssistantText;
        appendOutput(record, text);
        /* 思考与用量：面板要画「思考过程 · N 段 · tokens · 费用」，这里落定后随事件带回。
           以前只把 text 与 usage 累加在内部，流水里永远看不到推理。 */
        const thinking = thinkingTextOf(event.message);
        /* 思考耗时（ms）：同一列流水里工具行都带时长，思考行不带就"断一截"。 */
        const thoughtMs = record.turnStartedAt !== undefined ? Date.now() - record.turnStartedAt : 0;
        record.turnStartedAt = undefined;
        const thought: SubagentThoughtView | undefined = thinking
          ? {
              at: Date.now(),
              turn: nextTurn,
              thinking,
              ...(thoughtMs > 0 && thoughtMs < 30 * 60_000 ? { ms: thoughtMs } : {}),
              ...(usageOf(event.message) ? { usage: usageOf(event.message)! } : {}),
            }
          : undefined;
        if (thought) pushThought(record, thought);
        if (text.trim() || thought) {
          notify({
            type: "subagent_output",
            id: record.view.id,
            name: record.view.name,
            text: text.trim(),
            ...(thought ? { thought } : {}),
            timestamp: Date.now(),
          });
        }
        return;
      }
      if (event.type === "tool_execution_start") {
        if (isProgressTool(event.toolName)) record.progressThisTurn = true;
        const detail = toolDetail(event.toolName, event.args);
        reportProgress({
          code: "tool_running",
          params: { tool: event.toolName, detail: detail ? detail.slice(0, 80) : "" },
          text: `正在 ${event.toolName}${detail ? `：${detail.slice(0, 80)}` : ""}`,
        });
        const call: SubagentToolCallView = {
          id: event.toolCallId,
          name: event.toolName,
          status: "running",
          startedAt: Date.now(),
          endedAt: null,
          ...(detail ? { detail } : {}),
        };
        record.view.toolCalls.push(call);
        notify({
          type: "subagent_output",
          id: record.view.id,
          name: record.view.name,
          text: "",
          toolCall: { ...call },
          timestamp: Date.now(),
        });
        return;
      }
      if (event.type === "tool_execution_end") {
        reportProgress({
          code: event.isError ? "tool_failed" : "tool_done",
          params: { tool: event.toolName },
          text: `${event.isError ? "失败" : "完成"} ${event.toolName}`,
        });
        const call = record.view.toolCalls.find((entry) => entry.id === event.toolCallId);
        if (call) {
          call.status = event.isError ? "error" : "ok";
          call.endedAt = Date.now();
          const result = toolResultExcerpt(event.result);
          if (result) call.result = result;
          notify({
            type: "subagent_output",
            id: record.view.id,
            name: record.view.name,
            text: "",
            toolCall: { ...call },
            timestamp: Date.now(),
          });
        }
      }
    });

    /**
     * 能力段写进首轮任务书。
     *
     * SDK 只能通过 prompt 文本影响子 Agent 的行为（`prompt(text)` 不接受 skill 参数），
     * 所以"带着什么本事上场"必须由话讲清 —— 否则席位卡上印着 S2 M1，它自己不知道，
     * 自然不会去用。这段只在真有技能/MCP 时追加，空表不写废话。
     */
    const capabilityLine = [
      capabilities.skills.length > 0 ? "skill " + capabilities.skills.join(", ") : "",
      capabilities.mcp.length > 0 ? "MCP " + capabilities.mcp.join(", ") : "",
    ]
      .filter(Boolean)
      .join("；");
    const briefing = capabilityLine
      ? task + "\n\n（你的能力：" + capabilityLine + "。需要时用 tool_search 找对应工具再动手。）"
      : task;
    await session.prompt(briefing);

    const cancelled = abort.signal.aborted;
    record.view.status = cancelled ? "cancelled" : "completed";
    finalText = lastAssistantText(session.sessionManager.getBranch()) || record.lastAssistantText;
    finalMessages = branchMessages(session.sessionManager);
    if (cancelled) {
      /** 阀门原文不能被 "Cancelled" 盖掉 —— 主 Agent 靠它区分缺上下文与死循环。 */
      const guardText = record.guardTrip ? record.view.error : undefined;
      record.view.error = record.timedOut
        ? `Timed out after ${Math.round(timeoutMs / 60_000)} minutes`
        : guardText ?? "Cancelled";
    } else {
      ok = true;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    record.view.status = abort.signal.aborted ? "cancelled" : "failed";
    record.view.error = message;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
    unsubscribe?.();
    record.view.endedAt = Date.now();
    if (record.view.status === "running") {
      record.view.status = "failed";
      record.view.error = record.view.error ?? "Sub-agent ended unexpectedly";
    }
    try {
      record.session?.dispose();
    } catch {
      // Session already gone.
    }
    record.session = null;
    /**
     * 收尾顺序：先 dispose 会话（放开工作树里的文件句柄），再收 diff、再回收工作树。
     * 反过来在 Windows 上会撞「文件被占用」，补丁直接丢。
     */
    try {
      worktreePatch = await closeChildWorkspace(workspace, { keep: input.keepWorktree });
    } catch (error) {
      worktreePatch =
        "Patch collection failed: " + (error instanceof Error ? error.message : String(error));
    }
    /* 收尾结账：没用掉的预留退回池子 —— 「省下的额度自动转让给下一个」就靠这一步。 */
    releaseBudget(record);
    record.view.verification = checkSubagentVerification({
      output: record.view.output,
      toolCalls: record.view.toolCalls,
    });
    /**
     * 结论写回父会话的黑板：面板左栏"每个子 Agent 回话"靠的就是这条记录。
     * 不写的话，左栏只剩工具调用行，看不到它到底得出了什么结论。
     */
    try {
      const summary = (finalText || record.view.output || record.view.error || (ok ? "(no text output)" : "执行失败，无输出"))
        .trim()
        .slice(0, 4_000);
      const board = getCollabBoard(getAgentDir(), input.parentSessionId);
      let answerEntry: BoardEntry | null = null;
      if (summary) {
        /* 人只读 summary 那一行；全文进 detail，抽屉里展开看。 */
        const oneLine = summarize(summary, 39);
        answerEntry = board.post({
          author: { id: record.view.id, name: record.view.name, role: "subagent" },
          kind: ok ? "answer" : "note",
          text: oneLine,
          summary: oneLine,
          detail: summary,
          refs: ["subagent:" + record.view.id],
        });
      }
      /**
       * 卡住/翻轮的子 Agent → 转成一条 question，进主 Agent 的待办。
       *
       * 以前它只更新 gate 的 verify，条件就永久红着等人来点 —— 而真正的判断权在
       * 主 Agent 手里（它知道上下文，能决定重跑、换打法还是自己接手）。这里把
       * "需要人/主 Agent 拿主意"显式写进黑板：主 Agent 下次读板就会看到它。
       * 只在真的没干完时写，成功收工不写，免得把正常的报告也变成待办。
       */
      if (!ok) {
        const reason = (record.guardTrip ?? "failed") as GuardTrip | "failed";
        board.post({
          author: { id: record.view.id, name: record.view.name, role: "subagent" },
          kind: "question",
          // 「处置」而不是「判断」：按自主决策约束，主 Agent 直接接手
          // （缩小重派 / 换打法 / 自己干），只有硬边界（发布、删数据、越权）才升级给人。
          text: record.view.name + " 没跑完（" + reason + "），由你处置：" + summarize(summary || "没跑完", 60),
          summary: "需处置 · " + record.view.name + " · " + reason,
          detail: summary || undefined,
          refs: ["subagent:" + record.view.id, "need-help"],
        });
      }
      /**
       * 自动唤醒主 Agent：只对「交付成功」的那一条，且带次数上限（见 auto-resume.ts）。
       * 没有它，子 Agent 跑完只往黑板写一行，主 Agent 静止等人再喂一句 ——
       * 那段人工往返是整条链里最没信息量的等待。
       */
      if (ok && answerEntry) {
        void maybeAutoResume({
          sessionId: input.parentSessionId,
          entry: answerEntry,
          deliveredBy: record.view.name,
        });
      }
      /**
       * 收口交付清单：artifact + 同一个 task:<id> ref，前端据此把那一行勾上。
       * 只有真跑完（ok）才勾：失败/取消的交付品不该显得"已交付"。
       */
      if (ok) {
        board.post({
          author: { id: record.view.id, name: record.view.name, role: "subagent" },
          kind: "artifact",
          text: summarize(finalText || record.view.output || "(no text output)", 60),
          summary: "交付 · " + summarize(finalText || record.view.output || "", 28),
          refs: [deliveryRef],
        });
      }
    } catch {
      /* 黑板写失败不影响子 Agent 的结论与回传 */
    }
    /**
     * 解绑放在**所有**黑板写入之后：映射表是进程级 Map（上限 512，按插入淘汰），
     * 不清掉的话，映射被淘汰后这个已归档的子会话若还有异步写入，会回落到
     * board=自己的空黑板 —— 表现为「随便多出一条谁也没写的流水」。
     */
    unbindBoardScope(childSessionId);
    notify({ type: "subagent_finished", agent: snapshotView(record), timestamp: Date.now() });
  }

  const agent = snapshotView(record);
  /**
   * 隔离说明与补丁跟着结果一起回父 agent：父 agent 才知道改动在哪、要不要 git apply。
   * 这两段故意不走 condenseReport 的 1200 字符预算，否则 diff 会被摘要吃掉。
   */
  const workspaceBlock = worktreePatch
    ? `\n\n${workspace.note}\n\n${worktreePatch}`
    : `\n\n${workspace.note}`;
  if (ok) {
    /**
     * 省钱阀门三：回给主 Agent 的永远是极简摘要（原始输出只在面板里）。
     * 几千行日志直接回灌主上下文，会让后面每一轮都变贵。
     */
    const report = condenseReport(finalText || "(no text output)");
    const verification = agent.verification;
    const verificationLine = verification?.verified
      ? `Verification: test/build evidence found (${verification.reason}).`
      : `Verification: UNVERIFIED — ${verification?.reason ?? "no test evidence"}. This did not block completion; treat the report as research, not a validated change.`;
    /**
     * 缺口提示挂在 `condenseReport` 之外：父侧报告有 1200 字符预算，超了按行截断，
     * JSON 里的 `evidence` 会被吃掉 —— 外挂这一行才保证父知道「这份结论缺证据」。
     */
    const gapLine = evidenceGapNotice(finalText || "");
    return {
      agent,
      ok: true,
      text: `Sub-agent "${name}" completed.

${report.text}

${budgetLineOf(record)}
${verificationLine}${gapLine ? "\n\n" + gapLine : ""}${workspaceBlock}`,
      messages: finalMessages,
    };
  }
  const reason = record.view.error ?? "unknown error";
  return {
    agent,
    ok: false,
    text: buildSubagentFailureReport({
      id: record.view.id,
      name,
      status: record.view.status,
      trip: record.guardTrip,
      turns: record.assistantTurns,
      maxTurns: record.maxTurns,
      lastAction: lastEffectiveAction(record.view.toolCalls),
      changedFiles: changedFilesOf(record.view.toolCalls),
      conclusion: record.lastAssistantText,
      reason,
      timedOut: record.timedOut,
    }) + "\n" + budgetLineOf(record) + workspaceBlock,
    error: reason,
  };
}
