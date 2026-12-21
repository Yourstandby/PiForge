/**
 * 整场用量（按会话日志算，不靠内存）。
 *
 * 为什么需要它：session-activity 里的 usage 只活在内存快照里 ——
 * 进程一重启、会话一收尾就没了，于是协作面板底部那条「本会话合计」时有时无，
 * 已完成的对话还会随着活动窗口滚动而变小。日志是唯一权威。
 *
 * 日志真实形状（~/.pi/agent/sessions/<dir>/<session>.jsonl）：
 *   { "type": "message", "message": { "role": "assistant",
 *     "usage": { input, output, cacheRead, cacheWrite, totalTokens,
 *                cost: { total } } } }
 * 注意是 type === "message" 且 role === "assistant"，不是 type === "assistant"。
 *
 * 两条口径：
 *   1. 运行中 —— 日志刚变过：每次都重算（几 MB 的文本解析，按 mtime+size 去重）；
 *   2. 已收尾 —— 文件静置 SEAL_MS 以上：算出一次就 **冻结**（sealed=true），
 *      之后只读缓存。人查「这场花了多少」看到的是一个定值，不会每次打开都跳。
 */
import { readFileSync, statSync } from "fs";
import { loadModelCurrencies, resolveModelCostCurrency } from "../lib/model-currency-server.ts";
import { getAgentDir } from "./agent-dir.ts";

/** 静置多久算「这场已经结束」。 */
export const SEAL_MS = 30 * 60_000;

/**
 * 逐轮用量：一条 assistant 记录 = 一轮。
 *
 * 为什么要有它：整场合计（tokens/costUsd）没法还原到「哪条消息花了多少」，
 * 而协作面板的计量是按消息/段印的。日志里的时间戳是唯一能把两者对上的东西 ——
 * 前端拿段的时间窗去和 rounds 求交，历史消息因此也能显示账。
 */
export interface SessionUsageRound {
  /** 记录时间（ms）；解析不出来为 0，前端会跳过它，不会算错位。 */
  at: number;
  tokens: number;
  costUsd: number;
  /** CNY 桶：日志里 usage.cost.currency=CNY 的模型，金额原样进这里（不再乘汇率）。 */
  costCny: number;
  /** 这一轮里发起的工具调用数（重试重复调出去的照数）。 */
  toolCalls: number;
  /**
   * 这一轮里命中缓存的输入 token（按折扣价计价的那部分）。
   * 老日志（这个字段出现之前算出的 rounds）没有它，前端据 undefined 退回只印总数。
   */
  cacheTokens?: number;
  /** 这一轮里全价的部分：input + cacheWrite + output。 */
  realTokens?: number;
}

/** 一条 usage 的账：总数 + 缓存/实际的拆分（拆分只为展示，tokens 仍是权威总数）。 */
export interface Amount {
  tokens: number;
  costUsd: number;
  /** CNY 桶：usage.cost.currency=CNY 的金额，原样保留。 */
  costCny: number;
  /** 命中缓存的输入 token（折扣价）。 */
  cacheTokens: number;
  /** 全价的那些：input + cacheWrite + output。 */
  realTokens: number;
  /** 分项：计费弹窗按它印「输入 / 输出 / 思考 / 缓存读写」。 */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/** 只留最近这么多轮：面板要的是可见的历史，不是整份审计。 */
export const MAX_ROUNDS = 400;

export interface SessionUsage {
  sessionId: string;
  /** 有 usage 的 assistant 轮数。 */
  turns: number;
  tokens: number;
  costUsd: number;
  costCny: number;
  /** 整份日志的分项合计，与成本同口径（弹窗不再退回当前分支）。 */
  tokensBreakdown: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
  };
  /** 工具调用次数：assistant 消息里的 toolCall 块，重试重复调出去的也算。 */
  toolCalls: number;
  /** true = 这场已冻结，之后不再重算。 */
  sealed: boolean;
  /** 冻结时刻（未冻结为 0）。 */
  sealedAt: number;
  /** 逐轮用量（有界，按时间升序）。 */
  rounds: SessionUsageRound[];
}

interface Cache {
  usage: SessionUsage;
  mtimeMs: number;
  size: number;
}

const cache = new Map<string, Cache>();

/**
 * 一条 usage → 总数。四项都算钱，不能只取 input；
 * 缺 totalTokens 时自己加（老记录可能没有这个字段）。
 */
export function tokensOf(
  usage: unknown,
  provider?: string | null,
  model?: string | null,
  modelCurrencies?: Record<string, "USD" | "CNY"> | null,
): Amount | null {
  if (!usage || typeof usage !== "object") return null;
  const row = usage as {
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
    output?: number;
    reasoning?: number;
    totalTokens?: number;
    cost?: { total?: number; currency?: string } | number;
  };
  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const summed = num(row.input) + num(row.cacheRead) + num(row.cacheWrite) + num(row.output);
  const tokens = typeof row.totalTokens === "number" && row.totalTokens > 0 ? row.totalTokens : summed;
  const rawCost = typeof row.cost === "number" ? row.cost : row.cost?.total;
  const amount = num(rawCost);
  const declared = typeof row.cost === "object" ? row.cost?.currency : undefined;
  const currency = resolveModelCostCurrency(provider, model, declared, modelCurrencies);
  const costUsd = currency === "USD" ? amount : 0;
  const costCny = currency === "CNY" ? amount : 0;
  if (tokens === 0 && amount === 0) return null;
  /* 拆账：缓存 = 命中缓存的输入（折扣价）；实际 = 全价那几项。两者相加不改变 tokens 口径。 */
  const cacheTokens = num(row.cacheRead);
  const realTokens = num(row.input) + num(row.cacheWrite) + num(row.output);
  return {
    tokens,
    costUsd,
    costCny,
    cacheTokens,
    realTokens,
    input: num(row.input),
    output: num(row.output),
    cacheRead: cacheTokens,
    cacheWrite: num(row.cacheWrite),
    reasoning: num(row.reasoning),
  };
}

/** 从一行日志里挖出 usage（兼容两种形状：{type:"message",message:{...}} 与裸 assistant 记录）。 */
export function usageOfRecord(
  record: unknown,
  modelCurrencies?: Record<string, "USD" | "CNY"> | null,
): Amount | null {
  const typed = record as {
    type?: string;
    message?: { role?: string; usage?: unknown; provider?: string; model?: string };
    usage?: unknown;
  };
  if (typed?.type !== "message" && typed?.type !== "assistant") return null;
  const message = typed.message ?? (typed as { message?: unknown }).message;
  const role = (message as { role?: string } | undefined)?.role;
  if (role && role !== "assistant") return null;
  const provider = (message as { provider?: string } | undefined)?.provider;
  const model = (message as { model?: string } | undefined)?.model;
  return tokensOf(
    (message as { usage?: unknown } | undefined)?.usage ?? typed.usage,
    provider,
    model,
    modelCurrencies,
  );
}

/**
 * 一条记录里的工具调用次数。
 *
 * 日志形状：`message.content` 是块数组，一次调用是 `{type:"toolCall", name, arguments}`。
 * 只数 assistant 自己的调用 —— role=toolResult 的记录是「结果」，不是又一次调用。
 * 重试留下的重复调用照数：跟 token 一样，那几次是真的调出去了。
 */
export function toolCallsOfRecord(record: unknown): number {
  const typed = record as { type?: string; message?: { role?: string; content?: unknown } };
  if (typed?.type !== "message") return 0;
  const message = typed.message;
  if (!message || message.role !== "assistant") return 0;
  const content = message.content;
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    const type = (block as { type?: string } | null)?.type;
    /* tool_use 是同一件事的另一种写法，历史日志里都出现过。 */
    if (type === "toolCall" || type === "tool_use") count += 1;
  }
  return count;
}

/**
 * 解析整份日志。
 *
 * 同一轮重试会在日志里留下多条 assistant 记录（各自带自己的 usage），
 * 所以要**累加**而不是取最后一条 —— 那些 token 是真的花掉了。
 */
/** 记录时间：数字毫秒，或可解析的 ISO 串；解析不出来就是 0（宁缺勿错）。 */
export function atOfRecord(record: unknown): number {
  const typed = record as { timestamp?: unknown; at?: unknown; message?: { timestamp?: unknown } };
  for (const value of [typed?.timestamp, typed?.at, typed?.message?.timestamp]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

export function computeUsage(
  sessionId: string,
  lines: readonly string[],
  modelCurrencies?: Record<string, "USD" | "CNY"> | null,
): SessionUsage {
  let tokens = 0;
  let costUsd = 0;
  let costCny = 0;
  let turns = 0;
  let toolCalls = 0;
  const tokensBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const rounds: SessionUsageRound[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    /* 工具次数先算：没上报 usage 的轮次照样可能调过工具（本地模型 / 自建网关）。 */
    const calls = toolCallsOfRecord(record);
    toolCalls += calls;
    const amount = usageOfRecord(record, modelCurrencies);
    if (!amount) continue;
    tokens += amount.tokens;
    costUsd += amount.costUsd;
    costCny += amount.costCny;
    tokensBreakdown.input += amount.input;
    tokensBreakdown.output += amount.output;
    tokensBreakdown.cacheRead += amount.cacheRead;
    tokensBreakdown.cacheWrite += amount.cacheWrite;
    tokensBreakdown.reasoning += amount.reasoning;
    turns += 1;
    rounds.push({
      at: atOfRecord(record),
      tokens: amount.tokens,
      costUsd: amount.costUsd,
      costCny: amount.costCny,
      toolCalls: calls,
      cacheTokens: amount.cacheTokens,
      realTokens: amount.realTokens,
    });
  }
  return {
    sessionId,
    turns,
    tokens,
    costUsd,
    costCny,
    tokensBreakdown,
    toolCalls,
    sealed: false,
    sealedAt: 0,
    rounds: rounds.length > MAX_ROUNDS ? rounds.slice(-MAX_ROUNDS) : rounds,
  };
}

/**
 * 读一份会话日志的用量；已冻结的直接返回缓存。
 *
 * 冻结判据只有「静置」一条：日志里没有显式的 session_end 记录（实测），
 * 想靠记号判断收尾是猜测。静置 SEAL_MS 之后不再重算，语义仍然是
 * 「这个数字此后不再变动」。
 */
export function readSessionUsage(sessionId: string, sessionFile: string, now = Date.now()): SessionUsage | null {
  if (!sessionFile) return null;
  const cached = cache.get(sessionId);

  /* 先看文件有没有再长：静置冻结的是「这次读到的快照」，会话恢复后追加了新记录就必须解冻重算。 */
  let mtimeMs = 0;
  let size = 0;
  try {
    const stat = statSync(sessionFile);
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    return cached?.usage ?? null;
  }

  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    if (!cached.usage.sealed && now - mtimeMs > SEAL_MS) {
      const sealed = { ...cached.usage, sealed: true, sealedAt: now };
      cache.set(sessionId, { usage: sealed, mtimeMs, size });
      return sealed;
    }
    return cached.usage;
  }

  let text = "";
  try {
    text = readFileSync(sessionFile, "utf8");
  } catch {
    return cached?.usage ?? null;
  }
  const usage = computeUsage(sessionId, text.split("\n"), loadModelCurrencies(getAgentDir()));
  /* 首次读到就已经很旧：直接冻上，省得下次再全量解析一遍。 */
  const frozen = now - mtimeMs > SEAL_MS ? { ...usage, sealed: true, sealedAt: now } : usage;
  cache.set(sessionId, { usage: frozen, mtimeMs, size });
  return frozen;
}

export function forgetSessionUsage(sessionId: string): void {
  cache.delete(sessionId);
}

export function resetSessionUsageForTest(): void {
  cache.clear();
}
