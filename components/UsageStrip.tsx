"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { useCurrency } from "@/hooks/useCurrency";
import { useDismissOnOutsideClick } from "@/hooks/useDismissOnOutsideClick";
import { UsagePopover, type UsageLedgerView } from "./UsagePopover";
import { UsageDashboard } from "./UsageDashboard";

import type { ContextUsage, SessionActivity, SessionStats } from "./usage-types";
import type { ContextBudget } from "@/lib/pi-types";
import type { UpstreamProviderUsage } from "@/lib/upstream-usage/types";
/* 与协作底栏共用同一份口径与格式化：两处各算一套就是两个金额打架的根因。 */
import { compactTokens, quotaTextOf } from "@/lib/collab/session-meters";

export interface UsageStripProps {
  sessionStats?: SessionStats | null;
  contextUsage?: ContextUsage | null;
  /** Host 算好的上下文预算：与对话区那个圆环同源，颜色只看 level。 */
  contextBudget?: ContextBudget | null;
  activity?: SessionActivity | null;
  upstreamUsage?: UpstreamProviderUsage | null;
  allUsages?: UpstreamProviderUsage[];
  loading?: boolean;
  onRefresh?: () => void;
  /**
   * 累计真账（整份会话日志累加）：含被 fork / compaction 淘汰的支线。
   *
   * 有它就用它算费用与 Token —— sessionStats 只算当前活动分支，同一场跑到后面
   * 会明显偏小，和协作底栏（同一份 lib/collab/session-meters 口径）对不上。
   * 上下文占比、缓存命中仍来自 sessionStats：那两格描述「现在」，不是账。
   */
  ledger?: UsageLedgerView | null;
}

/**
 * 输入框下方常驻的一行用量（费用 / 上下文 / 缓存命中 / 上游额度）。
 *
 * 之前这些数字只躲在状态栏 chip 的原生 title 里：要悬停才出现、延迟由
 * 浏览器决定、位置不可控、经常盖住正文。这里改成常驻一行 + 点击展开
 * `UsagePopover`（复用同一套面板，向上展开到对话正文区域）。
 *
 * 性能：流式期间用 ref 直接改金额文本节点，不 setState，不触发重渲染。
 */
export const UsageStrip = React.memo(function UsageStrip({
  sessionStats = null,
  contextUsage = null,
  contextBudget = null,
  activity = null,
  upstreamUsage = null,
  allUsages = [],
  loading = false,
  onRefresh,
  ledger = null,
}: UsageStripProps) {
  const { t } = useI18n();
  const { formatCost } = useCurrency();
  const [open, setOpen] = useState(false);
  const [dashboardOpen, setDashboardOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const costRef = useRef<HTMLSpanElement>(null);

  const tks = sessionStats?.tokens;
  // 会话成本按币种分桶：USD 桶按实盘汇率折算，CNY 桶原样计入。
  const branchCostUsd = sessionStats?.costUsd ?? sessionStats?.cost ?? 0;
  /* 累计真账优先：被淘汰的支线也是真花掉的钱。 */
  /* 两个币种桶必须同源：用整份日志就都用日志的，别拿当前分支的 CNY 补。 */
  const ledgerCost =
    (ledger?.costUsd ?? 0) > 0 || (ledger?.costCny ?? 0) > 0;
  const costUsd = ledgerCost ? (ledger?.costUsd ?? 0) : branchCostUsd;
  const costCny = ledgerCost ? (ledger?.costCny ?? 0) : (sessionStats?.costCny ?? 0);

  /**
   * 汇率格式化函数每次渲染都是新引用：放进 ref，避免 effect 在流式期间
   * 每次渲染都退订重订（订阅抖动会让数字短暂回跳）。
   */
  const moneyRef = useRef(formatCost);
  moneyRef.current = formatCost;
  const costUsdRef = useRef(costUsd);
  costUsdRef.current = costUsd;
  const costCnyRef = useRef(costCny);
  costCnyRef.current = costCny;

  useEffect(() => {
    const setText = (el: HTMLSpanElement | null, text: string) => {
      if (!el || el.textContent === text) return;
      el.textContent = text;
    };
    const render = (usd: number, cny: number) => {
      const hasAny = usd > 0 || cny > 0;
      setText(costRef.current, moneyRef.current({ usd: hasAny ? usd : 0, cny: hasAny ? cny : 0 }));
    };
    render(costUsd, costCny);
  }, [costUsd, costCny]);

  const toggle = useCallback(() => {
    if (containerRef.current) {
      setAnchorRect(containerRef.current.getBoundingClientRect());
    }
    setOpen((prev) => !prev);
  }, []);

  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideClick(containerRef, open, close);

  /**
   * 会话 token 总数：四项相加（缓存读写也算，它们同样花钱），
   * 缺 `total` 字段时也能算，不依赖上游是否补了汇总。
   */
  const branchTokens = tks
    ? tks.input + tks.output + tks.cacheRead + tks.cacheWrite
    : (sessionStats?.tokens.total ?? 0);
  const sessionTokens = (ledger?.tokens ?? 0) > 0 ? ledger!.tokens : branchTokens;
  const hasSessionData = sessionTokens > 0;
  /**
   * 工具调用次数来自 `activity`（与 token 用量**无关**：没上报 usage 的会话
   * 照样调过工具）。所以它单独参与「这一行要不要出现」的判断，
   * 否则零用量会话里那个最实在的数字反而被整行藏掉。
   */
  const toolTotal = activity?.toolCalls.total ?? 0;
  const ctxWindowTokens = contextBudget?.ceiling || contextUsage?.contextWindow || 0;
  const hasContext = ctxWindowTokens > 0;
  const hasUpstream = Boolean(upstreamUsage) || allUsages.length > 0;
  if (!hasSessionData && !hasContext && !hasUpstream && toolTotal === 0) return null;

  const cacheHit =
    sessionStats?.cacheHitRate != null && Number.isFinite(sessionStats.cacheHitRate)
      ? sessionStats.cacheHitRate
      : tks && tks.input + tks.cacheRead + tks.cacheWrite > 0 && tks.cacheRead > 0
        ? (tks.cacheRead / (tks.input + tks.cacheRead + tks.cacheWrite)) * 100
        : null;

  /**
   * 上下文占比只有一个分母：模型真实窗口（`contextBudget` 由 Host 算）。
   * 老路径（只有 contextUsage）只在预算缺字段时兑底，避免两套数字打架。
   */
  const ctxPercent =
    contextBudget && contextBudget.ceiling > 0 && contextBudget.tokens !== null
      ? contextBudget.ratioToCeiling * 100
      : (contextUsage?.percent ?? null);
  const ctxColor =
    contextBudget?.level === "critical"
      ? "var(--danger)"
      : contextBudget?.level === "warn"
        ? "var(--warning)"
        : undefined;

  const quotaText = quotaTextOf(upstreamUsage);

  return (
    <div ref={containerRef} className="relative flex min-w-0 items-center">
      <button
        type="button"
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("usage.title")}
        className={`flex h-[22px] w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-md px-1.5 font-mono text-[11px] tabular-nums transition-colors duration-150 ${
          open
            ? "bg-bg-selected text-ink-soft"
            : "bg-transparent text-ink-faint hover:bg-bg-hover/60 hover:text-ink-soft"
        }`}
      >
        {hasSessionData && tks && (
          <span className="flex shrink-0 items-center gap-1">
            <span>{t("usage.strip.cost")}</span>
            <span ref={costRef} className="font-medium text-ink" title={t("usage.strip.ledgerHint")}>
              {formatCost({ usd: costUsd, cny: costCny })}
            </span>
          </span>
        )}

        {/* token 数按 k / M 取整（compactTokens）：精确到个位在这一行读不动。 */}
        {hasSessionData && (
          <span className="flex shrink-0 items-center gap-1">
            <span>{t("usage.strip.tokens")}</span>
            <span className="font-medium text-ink">{compactTokens(sessionTokens)}</span>
          </span>
        )}

        {/* 「这一场调了几次工具」：只数次数，不数成败 —— 失败的那次同样花了钱。 */}
        {toolTotal > 0 && (
          <span className="flex shrink-0 items-center gap-1">
            <span>{t("usage.strip.tools")}</span>
            <span className="font-medium text-ink">{toolTotal}</span>
          </span>
        )}

        {hasContext && (
          <span className="flex shrink-0 items-center gap-1" style={{ color: ctxColor }}>
            <span className={ctxColor ? "" : "text-ink-faint"}>{t("usage.strip.context")}</span>
            <span className={`font-medium ${ctxColor ? "" : "text-ink"}`}>
              {ctxPercent !== null ? `${ctxPercent.toFixed(1)}%` : "?"}
              <span className="text-ink-faint">
                {ctxWindowTokens ? `/${compactTokens(ctxWindowTokens)}` : ""}
              </span>
            </span>
          </span>
        )}

        {cacheHit !== null && cacheHit > 0 && (
          <span className="flex shrink-0 items-center gap-1">
            <span>{t("usage.strip.cacheHit")}</span>
            <span className="font-medium text-ink">{cacheHit.toFixed(1)}%</span>
          </span>
        )}

        {quotaText && (
          <span className="flex min-w-0 items-center gap-1 truncate">
            <span className="text-ink-faint">{t("usage.strip.quota")}</span>
            <span className="truncate font-medium text-ink-soft">{quotaText}</span>
          </span>
        )}

        {/* 展开指示：整行都是点击区，箭头只做提示。 */}
        <svg
          width="8"
          height="8"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={`ml-auto shrink-0 transition-transform duration-150 ${
            open ? "rotate-180 text-ink-soft" : "text-ink-faint"
          }`}
        >
          <polyline points="2 3.5 5 6.5 8 3.5" />
        </svg>
      </button>

      <UsagePopover
        open={open}
        onClose={close}
        anchorRect={anchorRect}
        sessionStats={sessionStats}
        ledger={ledger}
        contextUsage={contextUsage}
        activity={activity}
        upstreamUsage={upstreamUsage}
        allUsages={allUsages}
        loading={loading}
        onRefresh={onRefresh}
        onExpand={() => {
          setOpen(false);
          setDashboardOpen(true);
        }}
      />
      <UsageDashboard
        open={dashboardOpen}
        onClose={() => setDashboardOpen(false)}
        allUsages={allUsages}
        onRefreshUpstream={onRefresh}
      />
    </div>
  );
});
