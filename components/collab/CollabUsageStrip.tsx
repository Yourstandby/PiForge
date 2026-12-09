"use client";

import { useCallback, useRef, useState } from "react";
import type { CollabAgent } from "@/lib/collab/model";
import type { UsageSummary } from "@/lib/collab/usage";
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
  onOpenSeat,
}: {
  summary: UsageSummary;
  agents: readonly CollabAgent[];
  /** 点某席位：打开它的抽屉（与节点卡同一个出口）。 */
  onOpenSeat?: (agentId: string) => void;
}) {
  const { t } = useI18n();
  const { formatCost } = useCurrency();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutsideClick(containerRef, open, close);

  /* 一条上报都没有 = 这一场没有任何可信数字：整条不渲染，别在底栏挂一排 $0.00。 */
  if (!summary.total.reported && summary.turns.length === 0) return null;

  const seats = Object.entries(summary.bySeat)
    .sort((left, right) => right[1].costUsd - left[1].costUsd)
    .map(([agentId, amount]) => ({
      agentId,
      name: agents.find((agent) => agent.id === agentId)?.name ?? agentId,
      amount,
    }));
  const turns = new Set(seats.map((seat) => seat.agentId)).size;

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
        <span className="cu-cost">{formatCost({ usd: summary.total.costUsd }, 4)}</span>
        <span className="cu-sep" aria-hidden="true">
          ·
        </span>
        <span className="cu-tokens">
          {t("collab.usage.tokensShort", { tokens: formatTokenCount(summary.total.tokens) })}
        </span>
        <span className="cu-sep" aria-hidden="true">
          ·
        </span>
        <span className="cu-turns">{t("collab.usage.seatsShort", { count: String(turns) })}</span>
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
                <li key={seat.agentId} className="cu-seat">
                  <button
                    type="button"
                    className="cu-seat-name"
                    onClick={() => {
                      onOpenSeat?.(seat.agentId);
                      close();
                    }}
                  >
                    {seat.name}
                  </button>
                  <span className="cu-seat-cost">{formatCost({ usd: seat.amount.costUsd }, 4)}</span>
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
                  <span className="cu-turn-cost">{formatCost({ usd: row.costUsd }, 4)}</span>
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
