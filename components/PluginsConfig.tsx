"use client";

import { X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { PluginView } from "@/contract/domains/plugins";
import type { HostTransportInfo } from "@/contract/domains/providers";
import { ErrorNotice } from "./ErrorNotice";
import { useI18n } from "./I18nProvider";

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
    <div className="ui-dialog-backdrop" style={{ position: "fixed", inset: 0, zIndex: 1000, background: "var(--scrim)", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="settings-shell settings-shell--scroll">
                <header className="settings-shell-header">
          <div className="min-w-0">
            <div className="settings-shell-title">{t("settings.plugins.title")}</div>
            <div className="settings-row-hint">{t("settings.plugins.subtitle")}</div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => void load()} className="settings-button settings-button--ghost" disabled={loading}>{t("common.refresh")}</button>
            <button type="button" onClick={onClose} aria-label={t("common.close")} title={t("common.close")} className="settings-shell-close">
              <X size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div style={{ padding: 16 }}>
          <div style={{ display: "flex", gap: 12, padding: "10px 12px", borderRadius: 9, background: "var(--bg-panel)", border: "1px solid var(--border-subtle)", fontSize: 11, color: "var(--text-muted)", marginBottom: 14 }}>
            <div><strong>{t("settings.plugins.dir")}</strong> · <code>~/.pi/agent/plugins/&lt;id&gt;/plugin.json</code></div>
            <div style={{ marginLeft: "auto" }}><strong>WS</strong> · {transport?.wsUrl ?? t("settings.provider.notStarted")} · {t("settings.plugins.clients", { count: transport?.wsClients ?? 0 })}</div>
          </div>

          {error && (
          <ErrorNotice
            message={error}
            style={{ display: "block", color: "var(--danger)", fontSize: 12, marginBottom: 12 }}
            fallback={<span style={{ display: "block", fontSize: 12, color: "var(--text-dim)", marginBottom: 12 }}>{t("settings.plugins.waitingEngine")}</span>}
          />
        )}
          {loading && <div style={{ color: "var(--text-muted)", fontSize: 12 }}>{t("settings.provider.loading")}</div>}
          {!loading && plugins.length === 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 10,
                minHeight: 180,
                padding: "28px 22px",
                textAlign: "center",
                border: "1px dashed var(--border)",
                borderRadius: 10,
                color: "var(--text-muted)",
                fontSize: 12,
                lineHeight: 1.8,
              }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ opacity: 0.5 }}>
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

          <div style={{ display: "grid", gap: 10 }}>
            {plugins.map((plugin) => {
              const tone = STATUS_STYLE[plugin.status] ?? STATUS_STYLE.disabled;
              return (
                <section key={plugin.id} style={{ border: "1px solid var(--border-subtle)", borderRadius: 10, padding: 13, background: "var(--bg-elevated)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                        <strong style={{ fontSize: 13, color: "var(--text)" }}>{plugin.name}</strong>
                        <span style={{ fontSize: 10, color: "var(--text-muted)", fontFamily: "monospace" }}>{plugin.id}@{plugin.version}</span>
                        <span style={{ fontSize: 9.5, padding: "1px 7px", borderRadius: 999, border: `1px solid ${tone.border}`, background: tone.background, color: tone.color }}>{plugin.status}</span>
                        {plugin.tools.some((tool) => tool.mcp) && <span style={{ fontSize: 9.5, color: "var(--accent)" }}>{t("settings.plugins.mcpTool")}</span>}
                      </div>
                      {plugin.description && <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>{plugin.description}</div>}
                      {plugin.error && <div style={{ fontSize: 11, color: "var(--danger)", marginTop: 4 }}>{plugin.error}</div>}
                    </div>
                    <button onClick={() => void toggle(plugin)} disabled={busy === plugin.id} className={plugin.enabled ? "settings-button settings-button--ghost" : "settings-button settings-button--primary"}>
                      {busy === plugin.id
                        ? t("settings.plugins.toggling")
                        : plugin.enabled
                          ? t("settings.plugins.disable")
                          : t("settings.plugins.enable")}
                    </button>
                  </div>

                  <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 9, fontSize: 10.5, color: "var(--text-muted)" }}>
                    <span>{t("settings.plugins.toolCount", { count: plugin.tools.length })}</span>
                    <span>{t("settings.plugins.promptCount", { count: plugin.prompts })}</span>
                    <span>{t("settings.plugins.panelCount", { count: plugin.panels.length })}</span>
                    {plugin.loadedAt && (
                      <span>
                        {t("settings.plugins.loadedAt", {
                          time: new Date(plugin.loadedAt).toLocaleTimeString(),
                        })}
                      </span>
                    )}
                  </div>

                  {plugin.tools.length > 0 && (
                    <div style={{ marginTop: 8, display: "flex", flexWrap: "wrap", gap: 5 }}>
                      {plugin.tools.map((tool) => (
                        <span key={tool.name} title={tool.description} style={{ fontSize: 10, padding: "2px 7px", borderRadius: 5, background: tool.mcp ? "var(--bg-selected)" : "var(--bg-panel)", color: tool.mcp ? "var(--accent)" : "var(--text-muted)", fontFamily: "monospace" }}>
                          {tool.name.replace(/^plugin__[^_]+__/, "")}
                        </span>
                      ))}
                    </div>
                  )}

                  {plugin.panels.length > 0 && (
                    <div style={{ marginTop: 8, display: "grid", gap: 4 }}>
                      {plugin.panels.map((panel) => (
                        <details key={panel.id} style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          <summary style={{ cursor: "pointer" }}>{t("settings.plugins.panel", { title: panel.title })}</summary>
                          <pre style={{ whiteSpace: "pre-wrap", background: "var(--bg-panel)", padding: 8, borderRadius: 6, marginTop: 5, fontFamily: "var(--font-mono, monospace)", fontSize: 10.5 }}>{panel.body || t("settings.plugins.emptyPanel")}</pre>
                        </details>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

