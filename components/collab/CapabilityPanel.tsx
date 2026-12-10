"use client";

/**
 * 能力面：这个项目现在挂着的 MCP 服务，以及它们的开关。
 *
 * 只做真实可做的部分 —— 列出 `/api/mcp` 给出的服务、用 `/api/mcp/toggle` 启停。
 * 设计稿里「按 agent 授权 / 接入外部池」需要 Host 侧的能力位，这里没有，也不假装有：
 * 面板标题写明是「项目级」。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../I18nProvider";
import type { CollabHealth } from "@/hooks/useCollabHealth";
import { PLAN_RELATIVE } from "@/lib/collab/health-sources";
import { formatAge } from "@/lib/collab/format-age";

/**
 * 心跳那一行。
 *
 * 三种"没有"要分开说：开关关了 / 从没跑过 loop / 真的很久没打心跳。混成一句
 * 「无数据」就等于让这个指标失去判据价值 —— 人分不清是配置问题还是 loop 死了。
 */
function heartbeatText(health: CollabHealth | null): string {
  if (!health) return "监督心跳：未知（本机 Host 没回应）";
  if (!health.guardEnabled) return "监督心跳：已关闭（PIFORGE_TURNEND_GUARD=0）";
  if (health.heartbeatAgeMs === null) return "监督心跳：没有心跳文件（loop 没跑过）";
  return "监督心跳：" + formatAge(health.heartbeatAgeMs);
}

/**
 * loop 计划那一行。
 *
 * 「没有计划」是**能力未启用**，不是故障 —— 它原来挂在顶栏药丸里，于是每个新工作区都在报
 * 「缺源」。现在它归这里：能力面回答的正是「这个项目现在能做什么」。
 * 三态分开说，因为坏掉的计划会在 loop 里当场失败，而面板当时看起来一切正常。
 */
function planText(health: CollabHealth | null): string {
  if (!health) return "loop 计划：未知（本机 Host 没回应）";
  if (health.issues.includes(PLAN_RELATIVE)) return "loop 计划：读不出来（自动跑整个项目会被拒）";
  if (health.idle.includes(PLAN_RELATIVE)) return "loop 计划：没有（自动跑整个项目用不了，手动派活不受影响）";
  return "loop 计划：就绪";
}

interface McpRow {
  id: string;
  name?: string;
  transport?: string;
  type?: "stdio" | "http";
  scope: "global" | "project";
  status?: string;
  toolsCount?: number;
  disabled?: boolean;
  enabled?: boolean;
}

export function CapabilityPanel({
  cwd,
  onClose,
  footerSlot,
  health = null,
  onToggleGuard,
}: {
  cwd: string | null;
  onClose: () => void;
  /** 工作区健康：收尾守卫开关与心跳行从这里来（/api/collab/health）。 */
  health?: CollabHealth | null;
  onToggleGuard?: (enabled: boolean) => Promise<void>;
  /** 底栏插槽：面板是「这个项目能做什么」的汇总处，会话的模式（工具集）也归这里。 */
  footerSlot?: ReactNode;
}) {
  const { t } = useI18n();
  const [rows, setRows] = useState<McpRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [guardBusy, setGuardBusy] = useState(false);
  const [guardError, setGuardError] = useState<string | null>(null);
  const titleId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  /* 键盘/读屏契约：role="dialog" 只说了「这是个弹层」，aria-modal 才是告诉读屏器
     「弹层外面那棵树现在不算数」。打开时把焦点搬进面板（关闭按钮），关掉时还回原位 ——
     否则 Esc/关闭之后焦点落回 <body>，Tab 从页面最顶端重来一遍。 */
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  /* Esc 关闭：抽屉类面板没有 Esc 等于逼人去找那个 ✕。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const load = useCallback(async () => {
    try {
      const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      const response = await fetch(`/api/mcp${query}`, { cache: "no-store" });
      const data = (await response.json()) as { servers?: McpRow[]; error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setRows(data.servers ?? []);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (row: McpRow) => {
    setBusy(row.id);
    setError(null);
    try {
      const disabled = !(row.disabled || row.enabled === false || row.status === "disabled");
      const response = await fetch("/api/mcp/toggle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: row.id,
          scope: row.scope,
          disabled,
          ...(cwd ? { cwd } : {}),
        }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string; success?: boolean };
      if (!response.ok || data.success === false) {
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <aside
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="absolute inset-y-0 right-0 z-20 flex w-[320px] max-w-full flex-col border-l border-border bg-bg-elevated shadow-[-16px_0_34px_-22px_rgba(16,24,40,.34)]"
    >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-divider px-3 py-2">
        <h3 id={titleId} className="text-[12px] font-semibold text-ink">
          {t("collab.caps.title")}
        </h3>
        <span className="rounded-[4px] bg-bg-subtle px-1 font-mono text-[11px] leading-4 text-ink-muted">
          {t("collab.caps.scope")}
        </span>
        {/* 关闭键撑到 28×28：✕ 是最需要一击命中的控件，视觉上仍是一枚小字。 */}
        <button
          type="button"
          ref={closeRef}
          onClick={onClose}
          aria-label={t("common.close")}
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-[6px] text-[13px] leading-5 text-ink-muted hover:bg-bg-subtle hover:text-ink-soft focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
        >
          ✕
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        <h4 className="mb-1 font-mono text-[11px] uppercase tracking-[0.06em] text-ink-muted">MCP</h4>
        {rows.length === 0 ? (
          <p className="text-[11px] leading-5 text-ink-muted">{t("collab.caps.empty")}</p>
        ) : (
          <ul className="space-y-1">
            {rows.map((row) => {
              const off = row.disabled || row.enabled === false || row.status === "disabled";
              return (
                <li
                  key={`${row.scope}:${row.id}`}
                  className="flex items-center gap-1.5 rounded-[8px] border border-border-subtle px-2 py-1"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[11px] text-ink">{row.name || row.id}</p>
                    {/* 副行原来是 10px + ink-faint（#9ca3af ≈ 2.5:1）：既是本页字号下限之下，也不达标。 */}
                    <p className="truncate font-mono text-[11px] text-ink-muted">
                      {row.transport || row.type || "stdio"} · {row.scope}
                      {typeof row.toolsCount === "number" ? ` · ${row.toolsCount} tools` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void toggle(row)}
                    disabled={busy === row.id}
                    /* aria-pressed 把「启用/停用」这对动作变成一个有状态的开关：
                       读屏器读「已按下/未按下」，而不用靠按钮文字在两态之间来回变。 */
                    aria-pressed={!off}
                    className={`h-6 min-h-6 shrink-0 rounded-[6px] border px-2 text-[11px] leading-none transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent ${
                      off
                        ? "border-border text-ink-muted hover:bg-bg-subtle"
                        : "border-success-border bg-success-bg text-success hover:bg-success-bg"
                    }`}
                  >
                    {off ? t("collab.caps.enable") : t("collab.caps.disable")}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {/* 失败要主动播报：toggle 是异步的，出错时焦点仍停在按钮上，没有 live 区就没人告诉读屏器。 */}
        {error && (
          <p role="alert" className="mt-2 text-[11px] text-danger">
            {error}
          </p>
        )}
      </div>

      <footer className="shrink-0 border-t border-divider px-3 py-2">
        {/*
          收尾守卫：一个开关 + 一行心跳。
          放在这里而不是常驻工具栏 —— 遇到「它自己续了一轮」的人需要**找得到一个关的地方**，
          而平时它不该占位置。心跳那一行是判据：12 秒前 = loop 活着，没心跳 = 没跑过。
        */}
        <div className="mb-2 rounded-[6px] border border-[#EDEFF3] bg-[#FAFBFC] px-2 py-1.5">
          <label className="flex items-center gap-1.5 text-[11px] leading-4 text-ink">
            <input
              type="checkbox"
              className="h-3 w-3 accent-accent"
              checked={health ? health.guardEnabled : true}
              disabled={!health || !onToggleGuard || guardBusy}
              onChange={(event) => {
                const next = event.target.checked;
                if (!onToggleGuard) return;
                setGuardBusy(true);
                setGuardError(null);
                void onToggleGuard(next)
                  .catch((cause: unknown) => {
                    setGuardError(cause instanceof Error ? cause.message : String(cause));
                  })
                  .finally(() => setGuardBusy(false));
              }}
            />
            收尾守卫（带活停手时自动续一轮）
          </label>
          <p className="mt-0.5 text-[11px] leading-4 text-ink-muted">{heartbeatText(health)}</p>
          <p className="mt-0.5 text-[11px] leading-4 text-ink-muted">{planText(health)}</p>
          {guardError && (
            <p role="alert" className="mt-0.5 text-[11px] leading-4 text-danger">
              {guardError}
            </p>
          )}
        </div>
        {footerSlot ? <div className="mb-2">{footerSlot}</div> : null}
        <p className="text-[11px] leading-4 text-ink-muted">{t("collab.caps.hint")}</p>
      </footer>
    </aside>
  );
}
