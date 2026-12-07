"use client";

/**
 * 能力面：这个项目现在挂着的 MCP 服务，以及它们的开关。
 *
 * 只做真实可做的部分 —— 列出 `/api/mcp` 给出的服务、用 `/api/mcp/toggle` 启停。
 * 设计稿里「按 agent 授权 / 接入外部池」需要 Host 侧的能力位，这里没有，也不假装有：
 * 面板标题写明是「项目级」。
 */
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../I18nProvider";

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

export function CapabilityPanel({ cwd, onClose }: { cwd: string | null; onClose: () => void }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<McpRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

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
      role="dialog"
      aria-label={t("collab.caps.title")}
      className="absolute inset-y-0 right-0 z-20 flex w-[320px] max-w-full flex-col border-l border-[#E1E6EE] bg-white shadow-[-16px_0_34px_-22px_rgba(16,24,40,.34)]"
    >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-[#E8EAEE] px-3 py-2">
        <h3 className="text-[12px] font-semibold text-[#0F1729]">{t("collab.caps.title")}</h3>
        <span className="rounded-[4px] bg-[#F2F3F6] px-1 font-mono text-[10px] leading-4 text-[#6B7280]">
          {t("collab.caps.scope")}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="ml-auto rounded-[6px] px-1.5 py-0.5 text-[13px] leading-5 text-[#8A93A3] hover:bg-[#F2F3F6] hover:text-[#374151]"
        >
          ✕
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        <h4 className="mb-1 font-mono text-[10px] uppercase tracking-[0.06em] text-[#8A93A3]">MCP</h4>
        {rows.length === 0 ? (
          <p className="text-[11px] leading-5 text-[#9AA3B0]">{t("collab.caps.empty")}</p>
        ) : (
          <ul className="space-y-1">
            {rows.map((row) => {
              const off = row.disabled || row.enabled === false || row.status === "disabled";
              return (
                <li
                  key={`${row.scope}:${row.id}`}
                  className="flex items-center gap-1.5 rounded-[8px] border border-[#EDF0F5] px-2 py-1"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[11px] text-[#0F1729]">{row.name || row.id}</p>
                    <p className="truncate font-mono text-[9px] text-[#9AA3B0]">
                      {row.transport || row.type || "stdio"} · {row.scope}
                      {typeof row.toolsCount === "number" ? ` · ${row.toolsCount} tools` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void toggle(row)}
                    disabled={busy === row.id}
                    className={`h-5 shrink-0 rounded-[6px] border px-1.5 text-[11px] leading-none transition-colors disabled:opacity-50 ${
                      off
                        ? "border-[#E1E6EE] text-[#8A93A3] hover:bg-[#F7F8FA]"
                        : "border-[#CDE7D8] bg-[#F5FBF7] text-[#15803D] hover:bg-[#E9F6EE]"
                    }`}
                  >
                    {off ? t("collab.caps.enable") : t("collab.caps.disable")}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {error && <p className="mt-2 text-[11px] text-[#B42318]">{error}</p>}
      </div>

      <footer className="shrink-0 border-t border-[#E8EAEE] px-3 py-2">
        <p className="text-[11px] leading-4 text-[#9AA3B0]">{t("collab.caps.hint")}</p>
      </footer>
    </aside>
  );
}
