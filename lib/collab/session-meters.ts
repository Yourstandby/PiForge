/**
 * 计费行的数字：单 Agent 的 UsageStrip 与协作底栏共用这一份口径。
 *
 * 为什么必须共用：两处各算一套的后果是同一个会话在两种界面下显示两个金额
 * （实测 ¥1.7006 vs ¥0.0457）—— 谁都没算错，但用户只信其中一个，另一个就成了
 * 「计费 bug」。这里只做纯计算，不碰 React，方便单测钉住口径。
 */
import type { ContextBudget } from "@/lib/pi-types";
import type { SessionStats } from "@/hooks/agent-session/session-stats";
import type { SessionUsageView } from "@contract/domains/session-activity";
import type { UpstreamProviderUsage } from "@/lib/upstream-usage/types";

/** Token 数一律取整：1_048_576 → "1M"，不再出现 "1.0M" 这种小数。 */
export function compactTokens(value: number): string {
  if (value >= 1_000_000) return Math.round(value / 1_000_000) + "M";
  if (value >= 1000) return Math.round(value / 1000) + "k";
  return String(Math.round(value));
}

export interface StripMeters {
  costUsd: number;
  costCny: number;
  /** 输入 + 输出 + 缓存读写：四项都花钱。 */
  tokens: number;
  tools: number;
  /** 上下文占比（0–100）；没有真实窗口时是 null，界面不印问号以外的猜测。 */
  ctxPercent: number | null;
  ctxWindowTokens: number;
  ctxLevel: "ok" | "warn" | "critical" | null;
  cacheHit: number | null;
  /** 一行里有没有任何一个可信数字；false 就整行不渲染。 */
  any: boolean;
}

/**
 * 汇总成一行要显示的数字。
 *
 * 费用与 Token 按**累计真实花费**：优先 agents 帧的 SessionUsageView（整份 jsonl
 * 逐行累加，含被 fork / compaction 淘汰的支线）。Host 的 sessionStats 只算当前
 * 活动分支，同一场跑下来会明显偏小 —— 追问「这场到底花了多少」时那个数字答不上来。
 *
 * 其余三格（上下文占比、缓存命中、上游额度）仍只能来自 sessionStats / contextBudget，
 * 它们描述的是「现在」，不是账。
 */
export function stripMeters(input: {
  stats?: SessionStats | null;
  budget?: ContextBudget | null;
  usage?: SessionUsageView | null;
}): StripMeters {
  const stats = input.stats ?? null;
  const tks = stats?.tokens;
  /* 四项相加；四项都空（老 Host 只给 total）时回落到 total。 */
  const summed = tks ? tks.input + tks.output + tks.cacheRead + tks.cacheWrite : 0;
  const sessionTokens = summed > 0 ? summed : (stats?.tokens.total ?? 0);
  /**
   * 累计真账优先。它比 sessionStats 大是正常的：那份只算当前分支，
   * 而被 fork/compaction 丢掉的支线同样是真花掉的钱。
   */
  const ledgerTokens = input.usage?.tokens ?? 0;
  const tokens = ledgerTokens > 0 ? ledgerTokens : sessionTokens;
  /* USD 与 CNY 两个桶必须同源：用整份日志就都用日志的，别拿当前分支的 CNY 补。 */
  const ledgerCost = (input.usage?.costUsd ?? 0) > 0 || (input.usage?.costCny ?? 0) > 0;
  const costUsd = ledgerCost
    ? (input.usage?.costUsd ?? 0)
    : (stats?.costUsd ?? stats?.cost ?? 0);
  const costCny = ledgerCost ? (input.usage?.costCny ?? 0) : (stats?.costCny ?? 0);
  /* 工具次数优先取日志口径：没上报 usage 的会话也得显示它调过几次。 */
  const tools = input.usage?.toolCalls ?? 0;
  const budget = input.budget ?? null;
  const ctxPercent =
    budget && budget.ceiling > 0 && budget.tokens !== null ? budget.ratioToCeiling * 100 : null;
  const ctxWindowTokens = budget?.ceiling ?? 0;
  const cacheHit =
    stats?.cacheHitRate != null && Number.isFinite(stats.cacheHitRate)
      ? stats.cacheHitRate
      : tks && tks.input + tks.cacheRead + tks.cacheWrite > 0 && tks.cacheRead > 0
        ? (tks.cacheRead / (tks.input + tks.cacheRead + tks.cacheWrite)) * 100
        : null;
  const any = tokens > 0 || costUsd > 0 || costCny > 0 || tools > 0 || ctxWindowTokens > 0;
  return { costUsd, costCny, tokens, tools, ctxPercent, ctxWindowTokens, ctxLevel: budget?.level ?? null, cacheHit, any };
}

/** 上游额度那一格的文案：余额优先，其次窗口百分比，最后只留提供商名。 */
export function quotaTextOf(upstream: UpstreamProviderUsage | null | undefined): string | null {
  if (!upstream) return null;
  const window = upstream.windows?.[0];
  const balance = upstream.balance?.[0];
  if (upstream.rawLimit?.remaining != null) return upstream.providerName + " " + String(upstream.rawLimit.remaining);
  if (balance?.total) return upstream.providerName + " " + balance.total + (balance.currency ? " " + balance.currency : "");
  if (window) return upstream.providerName + " " + window.label + " " + Math.round(window.usedPercent) + "%";
  return upstream.providerName;
}
