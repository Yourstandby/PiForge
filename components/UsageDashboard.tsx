"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, RefreshCw, X } from "lucide-react";
import { useCurrency } from "@/hooks/useCurrency";
import { useI18n } from "./I18nProvider";
import type { UpstreamProviderUsage } from "@/lib/upstream-usage/types";
import type { UsageSummary } from "@/lib/usage-summary";
import { compactCount } from "@/lib/usage-format";
import { UsageLimitsTab } from "./usage-limits";
import "./usage-dashboard.css";

type RangeKey = "24h" | "7d" | "30d" | "90d";
type TabKey = "cost" | "tokens" | "limits";
type Breakdown = "model" | "day";

const RANGE_DAYS: Record<RangeKey, number> = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };

/** 面板偏好（范围 / 页签 / 明细切换 / 项目）落本地，下次打开保持上次看的样子。 */
const PREFS_KEY = "piforge.usage.dashboard";

/** 上次汇总结果落本地：面板一开就先画上次的数，网络回来再覆盖，不用等整目录扫盘。 */
const SUMMARY_CACHE_KEY = "piforge.usage.summary";
const SUMMARY_CACHE_MAX = 8;

function readSummaryCache(): Record<string, UsageSummary> {
  try {
    return JSON.parse(localStorage.getItem(SUMMARY_CACHE_KEY) ?? "{}") as Record<string, UsageSummary>;
  } catch {
    return {};
  }
}

function writeSummaryCache(key: string, data: UsageSummary) {
  try {
    const all = readSummaryCache();
    all[key] = data;
    const keys = Object.keys(all);
    for (const stale of keys.slice(0, Math.max(0, keys.length - SUMMARY_CACHE_MAX))) delete all[stale];
    localStorage.setItem(SUMMARY_CACHE_KEY, JSON.stringify(all));
  } catch {
    /* 存不下不影响使用 */
  }
}

/**
 * 汇总数据是 USD / CNY 双桶：先折成当前显示币种数值再参与占比/排序/图表，
 * 展示时只格式化、不再乘一次汇率（DeepSeek 等人民币报价模型否则会贵约 7 倍）。
 */
function useMoney() {
  const { toDisplayAmount, symbol } = useCurrency();
  const amount = (usd: number, cny = 0) => toDisplayAmount(usd, cny);
  const textOf = (value: number) => {
    if (!Number.isFinite(value)) return symbol + "0.00";
    return value >= 0.01 ? symbol + value.toFixed(2) : "<" + symbol + "0.01";
  };
  const text = (usd: number, cny = 0) => textOf(amount(usd, cny));
  return { amount, text, textOf };
}

export interface UsageDashboardProps {
  open: boolean;
  onClose: () => void;
  /** 上游额度（「限制」页用），与用量气泡同源。 */
  allUsages?: UpstreamProviderUsage[];
  onRefreshUpstream?: () => void;
}

export function UsageDashboard({ open, onClose, allUsages = [], onRefreshUpstream }: UsageDashboardProps) {
  const { t, locale } = useI18n();
  const { amount: toAmount, text: money } = useMoney();
  const [range, setRange] = useState<RangeKey>("7d");
  const [tab, setTab] = useState<TabKey>("tokens");
  const [breakdown, setBreakdown] = useState<Breakdown>("model");
  const [project, setProject] = useState("");
  const [data, setData] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [model, setModel] = useState<string | null>(null);
  const [prefsReady, setPrefsReady] = useState(false);
  const [projectOpen, setProjectOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const projectMenuRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as Partial<{ range: RangeKey; tab: TabKey; breakdown: Breakdown; project: string }>;
        if (saved.range && saved.range in RANGE_DAYS) setRange(saved.range);
        if (saved.tab === "cost" || saved.tab === "tokens" || saved.tab === "limits") setTab(saved.tab);
        if (saved.breakdown === "model" || saved.breakdown === "day") setBreakdown(saved.breakdown);
        if (typeof saved.project === "string") setProject(saved.project);
      }
    } catch {
      /* 偏好坏了就退回默认 */
    }
    setPrefsReady(true);
  }, []);

  useEffect(() => {
    if (!prefsReady) return;
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ range, tab, breakdown, project }));
    } catch {
      /* 写不进去不影响使用 */
    }
  }, [prefsReady, range, tab, breakdown, project]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (projectOpen) setProjectOpen(false);
        else if (model) setModel(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, model, projectOpen]);

  useEffect(() => {
    if (!projectOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!projectMenuRef.current?.contains(event.target as Node)) setProjectOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [projectOpen]);

  useEffect(() => {
    if (!prefsReady) return;
    let alive = true;
    const query = new URLSearchParams({ days: String(RANGE_DAYS[range]) });
    if (project) query.set("project", project);
    const cacheKey = query.toString();
    // 先画本地缓存，再后台拉新的；关着面板也拉一次，打开时服务端缓存已经是热的。
    const cached = readSummaryCache()[cacheKey];
    if (cached) setData(cached);
    if (open) {
      setLoading(true);
      setFailed(false);
    }
    fetch("/api/usage/summary?" + cacheKey, { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<UsageSummary>) : Promise.reject(new Error(String(res.status)))))
      .then((next) => {
        writeSummaryCache(cacheKey, next);
        if (alive) setData(next);
      })
      .catch(() => {
        if (alive && open) setFailed(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [prefsReady, open, range, project, attempt]);

  const costView = tab === "cost";
  const modelItem = model && data ? data.byModel.find((item) => item.model === model) ?? null : null;
  const projects = data?.projects ?? [];
  const currentProjectName = project
    ? projects.find((item) => item.cwd === project)?.project ??
      project.split(/[\\/]/).filter(Boolean).pop() ??
      project
    : null;
  const visibleProjects = projectQuery.trim()
    ? projects.filter((item) => item.project.toLowerCase().includes(projectQuery.trim().toLowerCase()))
    : projects;
  const share = (tokens: number, costUsd: number, costCny = 0) => {
    if (!data) return 0;
    const total = costView ? toAmount(data.totalCostUsd, data.totalCostCny ?? 0) : data.totalTokens;
    const value = costView ? toAmount(costUsd, costCny) : tokens;
    return total > 0 ? (value / total) * 100 : data.totalTokens > 0 ? (tokens / data.totalTokens) * 100 : 0;
  };

  if (!open) return null;

  return (
    <div className="ui-dialog-backdrop ud-backdrop" role="presentation" onClick={onClose}>
      <div
        className="ud-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t("usage.dash.title")}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ud-head">
          <div className="ud-crumb">
            <span className="ud-crumb-root">{t("usage.dash.title")}</span>
            <span className="ud-crumb-sep">/</span>
            <div className="ud-menu" ref={projectMenuRef}>
              <button
                type="button"
                className="ud-select"
                aria-haspopup="listbox"
                aria-expanded={projectOpen}
                aria-label={t("usage.dash.allProjects")}
                onClick={() => {
                  setProjectOpen((value) => !value);
                  setProjectQuery("");
                }}
              >
                <span className="ud-select-label">
                  {currentProjectName ?? t("usage.dash.allProjects")}
                </span>
                <ChevronDown size={12} strokeWidth={2} aria-hidden="true" className="ud-select-caret" />
              </button>
              {projectOpen && (
                <div className="ud-menu-pop" role="listbox" aria-label={t("usage.dash.allProjects")}>
                  {projects.length > 8 && (
                    <input
                      className="ud-menu-search"
                      value={projectQuery}
                      onChange={(event) => setProjectQuery(event.target.value)}
                      placeholder={t("usage.dash.allProjects")}
                      aria-label={t("usage.dash.allProjects")}
                      autoFocus
                    />
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={project === ""}
                    className="ud-menu-item"
                    onClick={() => {
                      setProject("");
                      setProjectOpen(false);
                    }}
                  >
                    <span className="ud-menu-label">{t("usage.dash.allProjects")}</span>
                    {project === "" && <Check size={12} strokeWidth={2} aria-hidden="true" />}
                  </button>
                  {visibleProjects.map((item) => (
                    <button
                      key={item.cwd}
                      type="button"
                      role="option"
                      aria-selected={project === item.cwd}
                      className="ud-menu-item"
                      title={item.cwd}
                      onClick={() => {
                        setProject(item.cwd);
                        setProjectOpen(false);
                      }}
                    >
                      <span className="ud-menu-label">{item.project}</span>
                      <span className="ud-menu-meta">
                        {compactCount(item.tokens)}
                        {project === item.cwd && <Check size={12} strokeWidth={2} aria-hidden="true" />}
                      </span>
                    </button>
                  ))}
                  {visibleProjects.length === 0 && (
                    <p className="ud-menu-empty">{t("usage.dash.empty")}</p>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="ud-controls">
            <div className="ud-ranges" role="group" aria-label={t("usage.dash.range")}>
              {(["24h", "7d", "30d", "90d"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={range === key}
                  className="ud-range"
                  onClick={() => setRange(key)}
                >
                  {t(("usage.dash.range" + key) as "usage.dash.range7d")}
                </button>
              ))}
            </div>
            <div className="ud-tabs" role="tablist">
              {(["cost", "tokens", "limits"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  className="ud-tab"
                  onClick={() => setTab(key)}
                >
                  {t(("usage.dash.tab" + key) as "usage.dash.tabcost")}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="ud-icon"
              aria-label={t("usage.dash.refresh")}
              title={t("usage.dash.refresh")}
              onClick={() => {
                load();
                onRefreshUpstream?.();
              }}
            >
              <RefreshCw size={13} strokeWidth={1.75} className={loading ? "ud-spin" : ""} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ud-icon"
              aria-label={t("usage.dash.close")}
              title={t("usage.dash.close")}
              onClick={onClose}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="ud-body">
          {tab === "limits" ? (
            <UsageLimitsTab usages={allUsages} />
          ) : failed ? (
            <p className="ud-note">{t("usage.dash.failed")}</p>
          ) : !data ? (
            <UsageSkeleton label={t("usage.dash.loading")} />
          ) : data.totalTokens === 0 ? (
            <p className="ud-note">{t("usage.dash.empty")}</p>
          ) : (
            <>
              <section className="ud-top">
                <div className="ud-hero">
                  <div className="ud-hero-value">
                    {costView ? money(data.totalCostUsd, data.totalCostCny ?? 0) : compactCount(data.totalTokens)}
                  </div>
                  <div className="ud-hero-sub">{t("usage.dash.sessions", { count: String(data.sessions) })}</div>
                  <ul className="ud-projects">
                    {data.projects.slice(0, 6).map((item) => (
                      <li key={item.cwd} className="ud-project">
                        <span className="ud-dot" aria-hidden="true" />
                        <span className="ud-project-name" title={item.project}>
                          {item.project}
                        </span>
                        <span className="ud-project-tokens">{compactCount(item.tokens)}</span>
                        <span className="ud-project-sessions">
                          {t("usage.dash.sessions", { count: String(item.sessions) })}
                        </span>
                        <span className="ud-project-meta">
                          {t("usage.dash.share", {
                            pct: share(item.tokens, item.costUsd, item.costCny ?? 0).toFixed(1),
                            cost: money(item.costUsd, item.costCny ?? 0),
                          })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                <DayChart data={data} locale={locale} costView={costView} />
              </section>

              <section className="ud-section">
                <h4 className="ud-h">{t("usage.dash.total")}</h4>
                <dl className="ud-stats">
                  {costView ? (
                    <>
                      <Stat label={t("usage.dash.costInput")} value={money(data.totals.cost.input, data.totals.costCny?.input ?? 0)} />
                      <Stat label={t("usage.dash.costOutput")} value={money(data.totals.cost.output, data.totals.costCny?.output ?? 0)} />
                      <Stat label={t("usage.dash.costCacheRead")} value={money(data.totals.cost.cacheRead, data.totals.costCny?.cacheRead ?? 0)} />
                      <Stat label={t("usage.dash.costCacheWrite")} value={money(data.totals.cost.cacheWrite, data.totals.costCny?.cacheWrite ?? 0)} />
                      <Stat label={t("usage.dash.cacheSavings")} value={money(data.totals.cacheSavingsUsd, data.totals.cacheSavingsCny ?? 0)} />
                    </>
                  ) : (
                    <>
                      <Stat label={t("usage.dash.processed")} value={compactCount(data.totals.processed)} />
                      <Stat label={t("usage.dash.cachedInput")} value={compactCount(data.totals.cachedInput)} />
                      <Stat label={t("usage.dash.uncachedInput")} value={compactCount(data.totals.uncachedInput)} />
                      <Stat label={t("usage.dash.output")} value={compactCount(data.totals.output)} />
                      <Stat label={t("usage.dash.cacheSavings")} value={money(data.totals.cacheSavingsUsd)} />
                    </>
                  )}
                </dl>
              </section>

              <section className="ud-section">
                <h4 className="ud-h">{t("usage.dash.byType")}</h4>
                <TypeBar data={data} costView={costView} />
              </section>

              <section className="ud-section">
                <div className="ud-details-head">
                  <h4 className="ud-h">{t("usage.dash.details")}</h4>
                  <div className="ud-tabs">
                    {(["model", "day"] as const).map((key) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={breakdown === key}
                        className="ud-tab"
                        onClick={() => setBreakdown(key)}
                      >
                        {key === "model" ? t("usage.dash.byModel") : t("usage.dash.byDay")}
                      </button>
                    ))}
                  </div>
                </div>
                <BreakdownTable
                  data={data}
                  breakdown={breakdown}
                  costView={costView}
                  share={share}
                  onModel={setModel}
                />
              </section>
            </>
          )}
        </div>
        {modelItem && (
          <ModelDialog item={modelItem} share={share} onClose={() => setModel(null)} />
        )}
      </div>
    </div>
  );
}

function UsageSkeleton({ label }: { label: string }) {
  return (
    <div className="ud-skeleton" role="status" aria-label={label}>
      <div className="ud-skeleton-row">
        <span className="ud-skeleton-block ud-skeleton-hero" />
        <span className="ud-skeleton-block ud-skeleton-chart" />
      </div>
      <span className="ud-skeleton-block ud-skeleton-line" />
      <span className="ud-skeleton-block ud-skeleton-bar" />
      <span className="ud-skeleton-block ud-skeleton-table" />
    </div>
  );
}

function ModelDialog({
  item,
  share,
  onClose,
}: {
  item: UsageSummary["byModel"][number];
  share: (tokens: number, costUsd: number, costCny?: number) => number;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { text: money } = useMoney();
  return (
    <div className="ud-model-backdrop" role="presentation" onClick={onClose}>
      <div
        className="ud-model-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t("usage.dash.modelDetail")}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ud-model-head">
          <h4 className="ud-model-title">{item.model}</h4>
          {!item.priced && <span className="ud-model-badge">{t("usage.dash.unpriced")}</span>}
          <button
            type="button"
            className="ud-icon"
            aria-label={t("usage.dash.close")}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>
        <dl className="ud-stats">
          <Stat label={t("usage.dash.processed")} value={compactCount(item.tokens)} />
          <Stat label={t("usage.dash.uncachedInput")} value={compactCount(item.input)} />
          <Stat label={t("usage.dash.cachedInput")} value={compactCount(item.cacheRead)} />
          <Stat label={t("usage.dash.output")} value={compactCount(item.output)} />
          <Stat
            label={t("usage.dash.colCost")}
            value={item.priced ? money(item.costUsd, item.costCny ?? 0) : t("usage.dash.unpriced")}
          />
          <Stat label={t("usage.dash.colShare")} value={share(item.tokens, item.costUsd, item.costCny ?? 0).toFixed(1) + "%"} />
          <Stat label={t("usage.dash.cacheSavings")} value={money(item.savingsUsd, item.savingsCny ?? 0)} />
        </dl>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="ud-stat">
      <dt className="ud-stat-label">{label}</dt>
      <dd className="ud-stat-value">{value}</dd>
    </div>
  );
}

function DayChart({ data, locale, costView }: { data: UsageSummary; locale: string; costView: boolean }) {
  const { t } = useI18n();
  const { amount, text, textOf } = useMoney();
  const [hover, setHover] = useState<number | null>(null);
  // 换范围/项目后数据换了，旧悬停下标会指到别的日子上，清掉。
  useEffect(() => setHover(null), [data]);
  const valueOf = (item: { tokens: number; costUsd: number; costCny?: number }) =>
    costView ? amount(item.costUsd, item.costCny ?? 0) : item.tokens;
  const max = Math.max(1e-9, ...data.byDay.map((item) => valueOf(item)));
  const tickText = (value: number) => (costView ? textOf(value) : compactCount(value));
  const width = 520;
  const height = 168;
  const padX = 34;
  const padTop = 10;
  const padBottom = 22;
  const points = data.byDay;
  const innerW = width - padX - 6;
  const innerH = height - padTop - padBottom;
  const stepX = points.length > 1 ? innerW / (points.length - 1) : 0;
  const x = (index: number) => padX + index * stepX;
  const y = (value: number) => padTop + innerH - (value / max) * innerH;
  const line = points.map((item, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(valueOf(item)).toFixed(1)}`).join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(1)},${padTop + innerH} L${padX},${padTop + innerH} Z`;
  const ticks = [max, max / 2, 0];

  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / rect.width;
    const position = (ratio * width - padX) / (stepX || 1);
    setHover(Math.max(0, Math.min(points.length - 1, Math.round(position))));
  };

  const hovered = hover != null ? points[hover] : null;
  return (
    <div className="ud-chart">
      <div className="ud-chart-title">{t("usage.dash.chartTitle")}</div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="ud-chart-svg"
        role="img"
        aria-label={t("usage.dash.chartTitle")}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id="ud-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="ud-chart-stop-top" />
            <stop offset="100%" className="ud-chart-stop-bottom" />
          </linearGradient>
        </defs>
        {ticks.map((value) => (
          <g key={value}>
            <line
              x1={padX}
              x2={width - 6}
              y1={y(value)}
              y2={y(value)}
              className="ud-chart-grid"
            />
            <text x={padX - 6} y={y(value) + 3} textAnchor="end" className="ud-chart-tick">
              {tickText(value).replace(".00", "")}
            </text>
          </g>
        ))}
        <path d={area} fill="url(#ud-area)" />
        <path d={line} className="ud-chart-line" fill="none" />
        {hover != null && hovered && (
          <>
            <line
              x1={x(hover)}
              x2={x(hover)}
              y1={padTop}
              y2={padTop + innerH}
              className="ud-chart-cursor"
            />
            <circle cx={x(hover)} cy={y(valueOf(hovered))} r={3.5} className="ud-chart-dot" />
          </>
        )}
        {points.map((item, index) =>
          index === 0 || index === points.length - 1 || index === Math.floor(points.length / 2) ? (
            <text
              key={item.day}
              x={x(index)}
              y={height - 6}
              textAnchor={index === 0 ? "start" : index === points.length - 1 ? "end" : "middle"}
              className="ud-chart-tick"
            >
              {new Intl.DateTimeFormat(locale.startsWith("zh") ? "zh-CN" : "en-US", {
                month: "numeric",
                day: "numeric",
              }).format(new Date(item.day + "T00:00:00"))}
            </text>
          ) : null
        )}
      </svg>
      {hover != null && hovered && (
        <div
          className="ud-tooltip"
          style={{ left: `${(x(hover) / width) * 100}%` }}
          role="status"
        >
          <div className="ud-tooltip-day">
            {new Intl.DateTimeFormat(locale.startsWith("zh") ? "zh-CN" : "en-US", {
              month: "numeric",
              day: "numeric",
            }).format(new Date(hovered.day + "T00:00:00"))}
          </div>
          <div className="ud-tooltip-row">
            <span className="ud-dot" aria-hidden="true" />
            <span>{t("usage.dash.tooltipTotal")}</span>
            <b>{costView ? text(hovered.costUsd, hovered.costCny ?? 0) : compactCount(hovered.tokens)}</b>
          </div>
        </div>
      )}
    </div>
  );
}

function TypeBar({ data, costView }: { data: UsageSummary; costView: boolean }) {
  const { t } = useI18n();
  const { amount, textOf } = useMoney();
  const parts = costView
    ? [
        { key: "input", label: t("usage.dash.costInput"), value: amount(data.totals.cost.input, data.totals.costCny?.input ?? 0), tone: "input" },
        { key: "cached", label: t("usage.dash.costCacheRead"), value: amount(data.totals.cost.cacheRead, data.totals.costCny?.cacheRead ?? 0), tone: "cached" },
        { key: "output", label: t("usage.dash.costOutput"), value: amount(data.totals.cost.output, data.totals.costCny?.output ?? 0), tone: "output" },
      ]
    : [
        { key: "input", label: t("usage.dash.typeInput"), value: data.totals.uncachedInput, tone: "input" },
        { key: "cached", label: t("usage.dash.typeCached"), value: data.totals.cachedInput, tone: "cached" },
        { key: "output", label: t("usage.dash.typeOutput"), value: data.totals.output, tone: "output" },
      ];
  const total = Math.max(1, parts.reduce((sum, part) => sum + part.value, 0));
  return (
    <>
      <div className="ud-typebar">
        {parts.map((part) => (
          <span
            key={part.key}
            className={`ud-typebar-part ud-typebar-${part.tone}`}
            style={{ width: `${(part.value / total) * 100}%` }}
          />
        ))}
      </div>
      <ul className="ud-legend">
        {parts.map((part) => (
          <li key={part.key}>
            <span className={`ud-dot ud-dot-${part.tone}`} aria-hidden="true" />
            {part.label}{" "}
            <span className="ud-legend-value">{costView ? textOf(part.value) : compactCount(part.value)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function BreakdownTable({
  data,
  breakdown,
  costView,
  share,
  onModel,
}: {
  data: UsageSummary;
  breakdown: Breakdown;
  costView: boolean;
  share: (tokens: number, costUsd: number, costCny?: number) => number;
  onModel?: (model: string) => void;
}) {
  const { t, locale } = useI18n();
  const { amount, text: money } = useMoney();
  const rows =
    breakdown === "model"
      ? data.byModel.map((item) => ({
          key: item.model,
          label: item.model,
          costUsd: item.costUsd,
          costCny: item.costCny ?? 0,
          priced: item.priced,
          tokens: item.tokens,
        }))
      : [...data.byDay]
          .filter((item) => item.tokens > 0)
          .reverse()
          .map((item) => ({
            key: item.day,
            label: new Intl.DateTimeFormat(locale.startsWith("zh") ? "zh-CN" : "en-US", {
              month: "numeric",
              day: "numeric",
            }).format(new Date(item.day + "T00:00:00")),
            costUsd: item.costUsd,
            costCny: item.costCny ?? 0,
            priced: item.costUsd > 0 || (item.costCny ?? 0) > 0,
            tokens: item.tokens,
          }));

  if (breakdown === "model" && costView)
    rows.sort((a, b) => amount(b.costUsd, b.costCny) - amount(a.costUsd, a.costCny));

  return (
    <table className="ud-table">
      <thead>
        <tr>
          <th className="ud-th-index">#</th>
          <th>{breakdown === "model" ? t("usage.dash.byModel") : t("usage.dash.byDay")}</th>
          <th className="ud-th-num">{t("usage.dash.colCost")}</th>
          <th className="ud-th-num">{t("usage.dash.colShare")}</th>
          <th className="ud-th-num">{t("usage.dash.colTokens")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={row.key} className="ud-row">
            <td className="ud-td-index">{index + 1}</td>
            <td className="ud-td-label">
              {onModel && breakdown === "model" ? (
                <button type="button" className="ud-model-link" onClick={() => onModel(row.key)}>
                  {row.label}
                </button>
              ) : (
                row.label
              )}
            </td>
            <td className="ud-td-num">{row.priced ? money(row.costUsd, row.costCny) : t("usage.dash.unpriced")}</td>
            <td className="ud-td-num">
              {(() => {
                const pct = share(row.tokens, row.costUsd, row.costCny);
                return (pct < 0.1 && row.tokens > 0 ? "<0.1" : pct.toFixed(1)) + "%";
              })()}
            </td>
            <td className="ud-td-num">{compactCount(row.tokens)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
