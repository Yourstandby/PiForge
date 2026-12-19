"use client";

import { useCallback, useRef, useState } from "react";
import type { CollabAgent } from "@/lib/collab/model";
import type { UsageSummary } from "@/lib/collab/usage";
/* 计费数字与单 Agent 的 UsageStrip 同一份口径：两处各算一套就会显示两个金额。 */
import { compactTokens, quotaTextOf, type StripMeters } from "@/lib/collab/session-meters";
import type { UpstreamProviderUsage } from "@/lib/upstream-usage/types";
import { formatTokenCount } from "@/lib/token-format";
import { useCurrency } from "@/hooks/useCurrency";
import { useDismissOnOutsideClick } from "@/hooks/useDismissOnOutsideClick";
import { useI18n } from "../I18nProvider";

/**
 * 协作面板底部的用量条：本场总共花了多少、谁花的、哪一轮花的。
 *
 * 为什么常驻一行而不是塞进抽屉：协作面板的钱是一群人一起花的，散在每个席位的
 * 思考卡里等于没有总账 —— 人要回答的是「这一场跑下来多少钱」，不是一个席位的细节。
 *
 * 三条与 lib/collab/usage.ts 对齐的口径：
 *  - 没上报就不显示金额（不显示 $0.00，那会被读成「免费」）；
 *  - 金额只按 USD 原值折算展示，不在汇总层混币种；
 *  - 轮次与席位相互独立编号，明细里同一轮只出现一次。
 */
export function CollabUsageStrip({
  summary,
  agents,
  meters,
  upstream = null,
  onOpenSeat,
}: {
  summary: UsageSummary;
  agents: readonly CollabAgent[];
  /** 与单 Agent 底栏同一源：费用/token/工具/上下文/缓存命中。 */
  meters: StripMeters;
  /** 上游额度：按会话当前 provider 查，和单 Agent 那格同一条数据。 */
  upstream?: UpstreamProviderUsage | null;
  /** 点某席位：打开它的抽屉（与节点卡同一个出口）。 */
  onOpenSeat?: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const { formatCost, toDisplayAmount } = useCurrency();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideClick(containerRef, open, close);

  /**
   * 一条可信数字都没有才整条不渲染。
   *
   * 以前只看 summary.reported（黑板/activity 聚合的那份），Host 侧黑板还空着的
   * 时候整条消失 —— 人看到的是输入框下方一片空白，而不是「这场还没花钱」。
   */
  if (!meters.any && !summary.reported) return null;

  /* 主 Agent 排在席位之前：它是这一场里花钱最多、也最容易被漏掉的那一位。 */
  const parentName = agents.find((agent) => agent.seat === "parent")?.name ?? "Director";
  const seats = [
    ...(summary.parent.reported
      ? [{ agentId: "", name: parentName, amount: summary.parent, isParent: true }]
      : []),
    ...Object.entries(summary.bySeat)
      .sort(
        (left, right) =>
          toDisplayAmount(right[1].costUsd, right[1].costCny) -
          toDisplayAmount(left[1].costUsd, left[1].costCny),
      )
      .map(([agentId, amount]) => ({
        agentId,
        name: agents.find((agent) => agent.id === agentId)?.name ?? agentId,
        amount,
        isParent: false,
      })),
  ];
  /* 人数只数席位：主 Agent 不是「人」，混进去会让「3 个席位」读成 4。 */
  const seatCount = Object.keys(summary.bySeat).length;

  const toggle = () => {
    if (containerRef.current) setAnchor(containerRef.current.getBoundingClientRect());
    setOpen((value) => !value);
  };

  return (
    <div ref={containerRef} className="collab-usage">
      <button
        type="button"
        className="cu-total"
        onClick={toggle}
        aria-expanded={open}
        title={t("collab.usage.title")}
      >
        {/* 「本会话合计」写在金额前：这三个字决定了人怎么读后面那个数字 ——
            是整场总共，还是一个席位的账。 */}
        {/* 「累计花费」而不是「本会话合计」：这个数是整份 jsonl 累加，含被 fork /
            compaction 淘汰的支线；只看当前分支会显得钱少了一大截。 */}
        <span className="cu-label" title={t("collab.usage.ledgerHint")}>
          {t("collab.usage.ledgerTotal")}
        </span>
        <span className="cu-cost">{formatCost({ usd: meters.costUsd, cny: meters.costCny }, 4)}</span>
        <span className="cu-sep" aria-hidden="true">
          ·
        </span>
        <span className="cu-tokens">{compactTokens(meters.tokens)}</span>
        {meters.tools > 0 && (
          <>
            <span className="cu-sep" aria-hidden="true">
              ·
            </span>
            <span className="cu-tools">
              {t("usage.strip.tools")} {meters.tools}
            </span>
          </>
        )}
        {meters.ctxWindowTokens > 0 && (
          <>
            <span className="cu-sep" aria-hidden="true">
              ·
            </span>
            <span className="cu-ctx">
              {t("usage.strip.context")} {meters.ctxPercent !== null ? meters.ctxPercent.toFixed(1) + "%" : "?"}
              {" / " + compactTokens(meters.ctxWindowTokens)}
            </span>
          </>
        )}
        {meters.cacheHit !== null && meters.cacheHit > 0 && (
          <>
            <span className="cu-sep" aria-hidden="true">
              ·
            </span>
            <span className="cu-cache">
              {t("usage.strip.cacheHit")} {meters.cacheHit.toFixed(1)}%
            </span>
          </>
        )}
        {quotaTextOf(upstream) && (
          <>
            <span className="cu-sep" aria-hidden="true">
              ·
            </span>
            <span className="cu-quota">
              {t("usage.strip.quota")} {quotaTextOf(upstream)}
            </span>
          </>
        )}
        <span className="cu-sep" aria-hidden="true">
          ·
        </span>
        {/* 席位说法固定用「N 个席位」：0 个时也照样说，避免变成「这里没东西」。 */}
        <span className="cu-turns">
          {seatCount > 0
            ? t("collab.usage.seatsShort", { count: String(seatCount) })
            : t("collab.usage.totalShort")}
        </span>
      </button>

      {open && anchor && (
        <>
          {/* 点外面关：复用全仓同一套关闭规则，不自己实现一份。 */}
          <div className="cu-scrim" onClick={close} aria-hidden="true" />
          <div
            className="cu-panel"
            style={{ bottom: Math.max(8, window.innerHeight - anchor.top + 6) }}
            role="dialog"
            aria-label={t("collab.usage.title")}
          >
            <div className="cu-head">
              <span className="cu-title">{t("collab.usage.title")}</span>
              <span className="cu-sub">
                {t("collab.usage.rounds", { count: String(summary.turns.length) })}
              </span>
              <button type="button" className="cu-close" onClick={close} aria-label={t("collab.usage.close")}>
                ✕
              </button>
            </div>

            <ul className="cu-seats">
              {seats.map((seat) => (
                <li key={seat.agentId || "parent"} className="cu-seat" data-parent={seat.isParent ? "true" : "false"}>
                  {/* 主 Agent 没有独立抽屉入口：它是这一栏本身，点了不该打开一个「它自己」的面板。 */}
                  <button
                    type="button"
                    className="cu-seat-name"
                    disabled={seat.isParent || !seat.agentId}
                    onClick={() => {
                      if (!seat.agentId) return;
                      onOpenSeat?.(seat.agentId);
                      close();
                    }}
                  >
                    {seat.name}
                  </button>
                  <span className="cu-seat-cost">{formatCost({ usd: seat.amount.costUsd, cny: seat.amount.costCny }, 4)}</span>
                  <span className="cu-seat-tokens">{formatTokenCount(seat.amount.tokens)}</span>
                </li>
              ))}
            </ul>

            <div className="cu-turnhead">
              <span>{t("collab.usage.turnCol")}</span>
              <span>{t("collab.usage.seatCol")}</span>
              <span>{t("collab.usage.tokensCol")}</span>
              <span>{t("collab.usage.costCol")}</span>
            </div>
            <ul className="cu-turnlist">
              {summary.turns.slice(0, 50).map((row) => (
                <li key={row.agentId + ":" + row.turn} className="cu-turnrow">
                  <span className="cu-turn-n">{t("collab.usage.turnShort", { count: String(row.turn) })}</span>
                  <span className="cu-turn-seat">{row.agentName}</span>
                  <span className="cu-turn-tokens">{formatTokenCount(row.tokens)}</span>
                  <span className="cu-turn-cost">{formatCost({ usd: row.costUsd, cny: row.costCny }, 4)}</span>
                </li>
              ))}
            </ul>
            {/* 只显示最近 50 轮：再往上翻不是账单问题，是明细问题，去抽屉里看。 */}
            {summary.turns.length > 50 && (
              <p className="cu-more">{t("collab.usage.more", { count: String(summary.turns.length - 50) })}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
