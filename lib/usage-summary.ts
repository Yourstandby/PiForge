/**
 * 全量用量汇总（按会话日志算，供「用量」面板用）。
 *
 * 数据源同 agent-host/session-usage.ts：~/.pi/agent/sessions/<dir>/<session>.jsonl，
 * 每行 type=message 且 role=assistant 的 usage 就是一轮的账。
 * 每个文件按 (mtime, size) 缓存解析结果，列表刷新只 stat 不重读。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { getSessionsDir } from "./session-reader.ts";
import { loadModelCurrencies, resolveModelCostCurrency } from "./model-currency-server.ts";

export type UsageRangeDays = 1 | 7 | 30 | 90;

export interface UsageRow {
  at: number;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  costCny: number;
  costInputUsd: number;
  costInputCny: number;
  costOutputUsd: number;
  costOutputCny: number;
  costCacheReadUsd: number;
  costCacheReadCny: number;
  costCacheWriteUsd: number;
  costCacheWriteCny: number;
  /** 这一轮的缓存节省：按计价币种分桶，cacheRead 的 token 按 input 与 cacheRead 差价算。 */
  savingsUsd: number;
  savingsCny: number;
}

interface SessionFile {
  sessionId: string;
  project: string;
  cwd: string;
  rows: UsageRow[];
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  value: SessionFile | null;
}

declare global {
  var __piforgeUsageSummaryCache: Map<string, CacheEntry> | undefined;
}

function cache(): Map<string, CacheEntry> {
  if (!globalThis.__piforgeUsageSummaryCache) globalThis.__piforgeUsageSummaryCache = new Map();
  return globalThis.__piforgeUsageSummaryCache;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function parseSessionFile(
  path: string,
  modelCurrencies: Record<string, "USD" | "CNY">,
): Promise<SessionFile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  let cwd = "";
  let sessionId = basename(path).replace(/\.jsonl$/, "");
  const rows: UsageRow[] = [];
  for (const line of text.split("\n")) {
    // 绝大多数行是 user/toolResult，没有 usage 也没有 session 头，直接跳过省掉整行 JSON.parse。
    if (!line.includes('"usage"') && !line.includes('"session"')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type === "session") {
      if (typeof entry.cwd === "string") cwd = entry.cwd;
      if (typeof entry.id === "string") sessionId = entry.id;
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message as Record<string, unknown> | undefined;
    if (!message || message.role !== "assistant") continue;
    const usage = message.usage as Record<string, unknown> | undefined;
    if (!usage) continue;
    const cost = usage.cost as Record<string, unknown> | undefined;
    const input = num(usage.input);
    const output = num(usage.output);
    const cacheRead = num(usage.cacheRead);
    const cacheWrite = num(usage.cacheWrite);
    if (input + output + cacheRead + cacheWrite === 0) continue;
    const at = Date.parse(String(entry.timestamp ?? "")) || num(message.timestamp) || 0;
    // 缓存节省：同一轮的 input 单价与 cacheRead 单价之差 × cacheRead token 数。
    const inputPrice = input > 0 ? num(cost?.input) / input : 0;
    const cachePrice = cacheRead > 0 ? num(cost?.cacheRead) / cacheRead : 0;
    const savings = inputPrice > cachePrice ? cacheRead * (inputPrice - cachePrice) : 0;
    // pi 的 usage.cost 是裸数字：DeepSeek 等按人民币报价的模型不能当 USD 桶。
    const currency = resolveModelCostCurrency(
      typeof message.provider === "string" ? message.provider : null,
      typeof message.model === "string" ? message.model : null,
      cost?.currency,
      modelCurrencies,
    );
    const isCny = currency === "CNY";
    rows.push({
      at,
      model: String(message.model ?? "unknown"),
      input,
      output,
      cacheRead,
      cacheWrite,
      costUsd: isCny ? 0 : num(cost?.total),
      costCny: isCny ? num(cost?.total) : 0,
      costInputUsd: isCny ? 0 : num(cost?.input),
      costInputCny: isCny ? num(cost?.input) : 0,
      costOutputUsd: isCny ? 0 : num(cost?.output),
      costOutputCny: isCny ? num(cost?.output) : 0,
      costCacheReadUsd: isCny ? 0 : num(cost?.cacheRead),
      costCacheReadCny: isCny ? num(cost?.cacheRead) : 0,
      costCacheWriteUsd: isCny ? 0 : num(cost?.cacheWrite),
      costCacheWriteCny: isCny ? num(cost?.cacheWrite) : 0,
      savingsUsd: isCny ? 0 : savings,
      savingsCny: isCny ? savings : 0,
    });
  }
  const project = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd : "—";
  return { sessionId, project, cwd, rows };
}

async function readSession(
  path: string,
  modelCurrencies: Record<string, "USD" | "CNY">,
): Promise<SessionFile | null> {
  let info;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  const cached = cache().get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.value;
  const value = await parseSessionFile(path, modelCurrencies);
  cache().set(path, { mtimeMs: info.mtimeMs, size: info.size, value });
  return value;
}

async function listSessionFiles(): Promise<string[]> {
  const root = getSessionsDir();
  const files: string[] = [];
  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return files;
  }
  const lists = await Promise.all(
    dirs.map(async (dir) => {
      try {
        return (await readdir(join(root, dir))).filter((name) => name.endsWith(".jsonl")).map((name) => join(root, dir, name));
      } catch {
        return []; // 目录被删/无权限就跳过
      }
    }),
  );
  for (const list of lists) files.push(...list);
  return files;
}

export interface UsageSummary {
  days: number;
  totalTokens: number;
  totalCostUsd: number;
  totalCostCny: number;
  sessions: number;
  byDay: Array<{ day: string; tokens: number; costUsd: number; costCny: number }>;
  totals: {
    processed: number;
    cachedInput: number;
    uncachedInput: number;
    output: number;
    cacheSavingsUsd: number;
    cacheSavingsCny: number;
    /** 费用拆分：输入 / 输出 / 缓存读取 / 缓存写入（USD 桶）。 */
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    /** 费用拆分（CNY 桶）。 */
    costCny: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  byModel: Array<{
    model: string;
    tokens: number;
    costUsd: number;
    costCny: number;
    priced: boolean;
    /** 未缓存输入（input + cacheWrite）/ 缓存读取 / 输出。 */
    input: number;
    cacheRead: number;
    output: number;
    savingsUsd: number;
    savingsCny: number;
  }>;
  projects: Array<{ project: string; cwd: string; sessions: number; tokens: number; costUsd: number; costCny: number }>;
}

function localDay(at: number): string {
  const d = new Date(at);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

export async function summarizeUsage(options: { days?: UsageRangeDays; project?: string; now?: number } = {}): Promise<UsageSummary> {
  const days: UsageRangeDays = options.days ?? 7;
  const now = options.now ?? Date.now();
  const cutoff = now - days * 24 * 60 * 60 * 1000;

  const byDayMap = new Map<string, { tokens: number; costUsd: number; costCny: number }>();
  const byModelMap = new Map<string, Omit<UsageSummary["byModel"][number], "priced">>();
  const projectMap = new Map<
    string,
    { project: string; sessions: Set<string>; tokens: number; costUsd: number; costCny: number }
  >();
  const sessionIds = new Set<string>();
  const totals = {
    processed: 0,
    cachedInput: 0,
    uncachedInput: 0,
    output: 0,
    cacheSavingsUsd: 0,
    cacheSavingsCny: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costCny: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  // 异步分 16 路读盘：同步整目录扫 900+ 会话会卡住事件循环，打开面板时整页都跟着顿。
  const modelCurrencies = loadModelCurrencies(join(getSessionsDir(), ".."));
  const paths = await listSessionFiles();
  const files: Array<SessionFile | null> = new Array(paths.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < paths.length) {
      const index = cursor++;
      files[index] = await readSession(paths[index], modelCurrencies);
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, paths.length) }, worker));

  for (const file of files) {
    if (!file) continue;
    const inProject = !options.project || file.cwd === options.project;
    for (const row of file.rows) {
      if (row.at < cutoff || row.at > now) continue;
      const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;

      // 项目列表始终给全量（不随筛选变空，否则下拉选完就再也切不回去）。
      const projectEntry =
        projectMap.get(file.cwd) ??
        { project: file.project, sessions: new Set<string>(), tokens: 0, costUsd: 0, costCny: 0 };
      if (inProject) {
        projectEntry.sessions.add(file.sessionId);
        projectEntry.tokens += tokens;
        projectEntry.costUsd += row.costUsd;
        projectEntry.costCny += row.costCny;
        projectMap.set(file.cwd, projectEntry);
      }

      if (!inProject) continue;
      totals.processed += tokens;
      totals.cachedInput += row.cacheRead;
      totals.uncachedInput += row.input + row.cacheWrite;
      totals.output += row.output;
      totals.cacheSavingsUsd += row.savingsUsd;
      totals.cacheSavingsCny += row.savingsCny;
      totals.cost.input += row.costInputUsd;
      totals.cost.output += row.costOutputUsd;
      totals.cost.cacheRead += row.costCacheReadUsd;
      totals.cost.cacheWrite += row.costCacheWriteUsd;
      totals.costCny.input += row.costInputCny;
      totals.costCny.output += row.costOutputCny;
      totals.costCny.cacheRead += row.costCacheReadCny;
      totals.costCny.cacheWrite += row.costCacheWriteCny;
      sessionIds.add(file.sessionId);

      const day = localDay(row.at);
      const dayEntry = byDayMap.get(day) ?? { tokens: 0, costUsd: 0, costCny: 0 };
      dayEntry.tokens += tokens;
      dayEntry.costUsd += row.costUsd;
      dayEntry.costCny += row.costCny;
      byDayMap.set(day, dayEntry);

      const modelEntry =
        byModelMap.get(row.model) ??
        { model: row.model, tokens: 0, costUsd: 0, costCny: 0, input: 0, cacheRead: 0, output: 0, savingsUsd: 0, savingsCny: 0 };
      modelEntry.tokens += tokens;
      modelEntry.costUsd += row.costUsd;
      modelEntry.costCny += row.costCny;
      modelEntry.input += row.input + row.cacheWrite;
      modelEntry.cacheRead += row.cacheRead;
      modelEntry.output += row.output;
      modelEntry.savingsUsd += row.savingsUsd;
      modelEntry.savingsCny += row.savingsCny;
      byModelMap.set(row.model, modelEntry);
    }
  }

  // 窗口是滚动 N×24h，桶必须从 cutoff 所在自然日开始铺，否则首日被截掉的量
  // 只进了总计、没进图表和「天」明细，切换 24h/7天时两边数字对不上。
  const byDay: UsageSummary["byDay"] = [];
  const dayCursor = new Date(cutoff);
  dayCursor.setHours(0, 0, 0, 0);
  const dayEnd = new Date(now);
  dayEnd.setHours(0, 0, 0, 0);
  while (dayCursor.getTime() <= dayEnd.getTime()) {
    const day = localDay(dayCursor.getTime());
    const entry = byDayMap.get(day) ?? { tokens: 0, costUsd: 0, costCny: 0 };
    byDay.push({ day, tokens: entry.tokens, costUsd: entry.costUsd, costCny: entry.costCny });
    dayCursor.setDate(dayCursor.getDate() + 1);
  }

  return {
    days,
    totalTokens: totals.processed,
    totalCostUsd: [...byModelMap.values()].reduce((sum, item) => sum + item.costUsd, 0),
    totalCostCny: [...byModelMap.values()].reduce((sum, item) => sum + item.costCny, 0),
    sessions: sessionIds.size,
    byDay,
    totals,
    byModel: [...byModelMap.values()]
      .map((value) => ({ ...value, priced: value.costUsd > 0 || value.costCny > 0 }))
      .sort((a, b) => b.tokens - a.tokens),
    projects: [...projectMap.entries()]
      .map(([cwd, value]) => ({
        project: value.project,
        cwd,
        sessions: value.sessions.size,
        tokens: value.tokens,
        costUsd: value.costUsd,
        costCny: value.costCny,
      }))
      .sort((a, b) => b.tokens - a.tokens),
  };
}
