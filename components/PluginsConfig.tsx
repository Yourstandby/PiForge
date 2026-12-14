"use client";

import { X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { PluginView } from "@/contract/domains/plugins";
import type { HostTransportInfo } from "@/contract/domains/providers";
import { ErrorNotice } from "./ErrorNotice";
import { useI18n } from "./I18nProvider";
import { ModalSurface } from "./ModalSurface";

interface PluginsResponse {
  plugins?: PluginView[];
  transport?: HostTransportInfo;
  error?: string;
}

const STATUS_STYLE: Record<string, { color: string; background: string; border: string }> = {
  loaded: { color: "var(--success)", background: "var(--success-bg, var(--bg-panel))", border: "var(--border)" },
  disabled: { color: "var(--text-muted)", background: "var(--bg-panel)", border: "var(--border)" },
  error: { color: "var(--danger)", background: "var(--bg-panel)", border: "var(--danger)" },
};

export function PluginsConfig({ onClose }: { onClose: () => void }) {
  const [plugins, setPlugins] = useState<PluginView[]>([]);
  const [transport, setTransport] = useState<HostTransportInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { t } = useI18n();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/plugins", { cache: "no-store" });
      const data = (await response.json()) as PluginsResponse;
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      setPlugins(data.plugins ?? []);
      setTransport(data.transport ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const toggle = useCallback(async (plugin: PluginView) => {
    setBusy(plugin.id);
    setError(null);
    try {
      const response = await fetch("/api/plugins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: plugin.id, enabled: !plugin.enabled }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [load]);

  return (
    <ModalSurface
      panelClassName="t-modal is-open settings-shell settings-shell--narrow"
      ariaLabelledBy="plugins-settings-title"
    >
      <header className="settings-shell-header">
        <h3 id="plugins-settings-title" className="settings-shell-title">
          {t("settings.plugins.title")}
        </h3>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" onClick={() => void load()} className="settings-button settings-button--ghost" disabled={loading}>
            {t("common.refresh")}
          </button>
          <button type="button" onClick={onClose} aria-label={t("common.close")} title={t("common.close")} className="settings-shell-close">
            <X size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="settings-shell-body">
        <p className="settings-row-hint -mt-1">{t("settings.plugins.subtitle")}</p>

        <section className="flex flex-col gap-2">
          <div className="settings-section-title">{t("settings.plugins.dir")}</div>
          <div className="settings-group">
            <div className="settings-row">
              <div className="min-w-0">
                <div className="settings-row-label">{t("settings.plugins.dir")}</div>
                <div className="settings-row-hint"><code className="font-mono">~/.pi/agent/plugins/&lt;id&gt;/plugin.json</code></div>
              </div>
            </div>
            <div className="settings-row">
              <div className="min-w-0">
                <div className="settings-row-label">WS</div>
                <div className="settings-row-hint">
                  {transport?.wsUrl ?? t("settings.provider.notStarted")} · {t("settings.plugins.clients", { count: transport?.wsClients ?? 0 })}
                </div>
              </div>
            </div>
          </div>
        </section>

        {error && (
          <ErrorNotice
            message={error}
            fallback={<div className="settings-row-hint">{t("settings.plugins.waitingEngine")}</div>}
          />
        )}

        <section className="flex flex-col gap-2">
          <div className="settings-section-title">
            {plugins.length > 0 ? t("settings.plugins.installed", { count: plugins.length }) : t("settings.plugins.title")}
          </div>
          {loading && <div className="settings-row-hint">{t("settings.provider.loading")}</div>}
          {!loading && plugins.length === 0 && (
            <div className="settings-empty">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3.2" y="3.2" width="17.6" height="17.6" rx="3.2" />
                <path d="M12 8.2v7.6M8.2 12h7.6" />
              </svg>
              <p style={{ margin: 0, maxWidth: 420 }}>
                {t("settings.plugins.empty1")}
                <code>plugin.json</code>
                {t("settings.plugins.empty2")}
                <code>index.js</code>
                {t("settings.plugins.empty3")}
                <code>activate(api)</code>
                {t("settings.plugins.empty4")}
              </p>
            </div>
          )}
          {plugins.length > 0 && (
            <div className="settings-group">
              {plugins.map((plugin) => {
                const tone = STATUS_STYLE[plugin.status] ?? STATUS_STYLE.disabled;
                return (
                  <div key={plugin.id} className="settings-row">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="settings-row-label font-medium">{plugin.name}</span>
                        <span className="font-mono text-[10px] text-ink-faint">{plugin.id}@{plugin.version}</span>
                        <span
                          style={{ fontSize: 10, padding: "1px 7px", borderRadius: 999, border: `1px solid ${tone.border}`, background: tone.background, color: tone.color }}
                        >
                          {plugin.status}
                        </span>
                        {plugin.tools.some((tool) => tool.mcp) && <span className="text-[10px] text-accent">{t("settings.plugins.mcpTool")}</span>}
                      </div>
                      {plugin.description && <div className="settings-row-hint">{plugin.description}</div>}
                      {plugin.error && <div className="settings-row-hint" style={{ color: "var(--danger)" }}>{plugin.error}</div>}
                      <div className="settings-row-hint flex flex-wrap gap-3">
                        <span>{t("settings.plugins.toolCount", { count: plugin.tools.length })}</span>
                        <span>{t("settings.plugins.promptCount", { count: plugin.prompts })}</span>
                        <span>{t("settings.plugins.panelCount", { count: plugin.panels.length })}</span>
                      </div>
                      {plugin.tools.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {plugin.tools.map((tool) => (
                            <span
                              key={tool.name}
                              title={tool.description}
                              className="rounded-md px-1.5 py-0.5 font-mono text-[10px]"
                              style={{ background: tool.mcp ? "var(--bg-selected)" : "var(--bg-panel)", color: tool.mcp ? "var(--accent)" : "var(--text-muted)" }}
                            >
                              {tool.name.replace(/^plugin__[^_]+__/, "")}
                            </span>
                          ))}
                        </div>
                      )}
                      {plugin.panels.length > 0 && (
                        <div className="mt-2 grid gap-1">
                          {plugin.panels.map((panel) => (
                            <details key={panel.id} className="text-[11px] text-ink-muted">
                              <summary className="cursor-pointer">{t("settings.plugins.panel", { title: panel.title })}</summary>
                              <pre className="mt-1.5 whitespace-pre-wrap rounded-md bg-[var(--bg-panel)] p-2 font-mono text-[10.5px]">{panel.body || t("settings.plugins.emptyPanel")}</pre>
                            </details>
                          ))}
                        </div>
                      )}
                    </div>
                    <button onClick={() => void toggle(plugin)} disabled={busy === plugin.id} className="settings-button settings-button--ghost">
                      {busy === plugin.id
                        ? t("settings.plugins.toggling")
                        : plugin.enabled
                          ? t("settings.plugins.disable")
                          : t("settings.plugins.enable")}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </ModalSurface>
  );
}

