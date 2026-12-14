"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { applyUiScale, UI_SCALE_STORAGE_KEY } from "@/lib/ui-scale";
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "./I18nProvider";
import { GeneralSettingsModal } from "./GeneralSettingsModal";
import { AboutSettingsSection } from "./settings/AboutSettingsSection";
import "./settings/settings-contrast.css";
import { AppearanceSettingsSection } from "./settings/AppearanceSettingsSection";
import { SkillsConfig } from "./SkillsConfig";
import { McpSettingsModal } from "./McpSettingsModal";
import { ExtensionsConfigModal } from "./ExtensionsConfigModal";
import { ModelsConfig } from "./ModelsConfig";
import { AutoRoutingConfig } from "./AutoRoutingConfig";
import { AuxModelsConfig } from "./AuxModelsConfig";
import { SceneConfig } from "./SceneConfig";
import { CustomProvidersConfig } from "./CustomProvidersConfig";
import { DevEnvironmentConfig } from "./DevEnvironmentConfig";
import { PluginsConfig } from "./PluginsConfig";

export type SettingsTab =
  | "general"
  | "appearance"
  | "skills"
  | "models"
  | "extensions"
  | "auto"
  | "aux"
  | "scene"
  | "mcp"
  | "dev"
  | "providers"
  | "plugins"
  | "about";

interface SettingsCenterProps {
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  sessionId: string | null;
  cwd: string | null;
  /** 模型类页面改完要会话重拉模型。 */
  onModelsChanged?: () => void;
}

const NAV_GROUPS: Array<{
  titleKey: TranslationKey;
  items: Array<{ id: SettingsTab; labelKey: TranslationKey }>;
}> = [
  {
    titleKey: "settings.menu.groupModels",
    items: [
      { id: "models", labelKey: "settings.menu.modelsLabel" },
      { id: "auto", labelKey: "settings.menu.autoLabel" },
      { id: "aux", labelKey: "settings.menu.auxLabel" },
      { id: "scene", labelKey: "settings.menu.sceneLabel" },
      { id: "providers", labelKey: "settings.menu.providerLabel" },
    ],
  },
  {
    titleKey: "settings.menu.groupExtensions",
    items: [
      { id: "plugins", labelKey: "settings.menu.pluginsLabel" },
      { id: "extensions", labelKey: "settings.menu.extensionsLabel" },
      { id: "mcp", labelKey: "settings.menu.mcpLabel" },
      { id: "skills", labelKey: "settings.menu.skillsLabel" },
    ],
  },
  {
    titleKey: "settings.menu.groupApp",
    items: [
      { id: "appearance", labelKey: "settings.menu.appearanceLabel" },
      { id: "general", labelKey: "settings.menu.generalLabel" },
      { id: "dev", labelKey: "settings.menu.devLabel" },
      { id: "about", labelKey: "settings.menu.aboutLabel" },
    ],
  },
];

/** tab → 导航标签 key：搜索结果来自别的页面时，末尾标出它在哪一页。 */
const TAB_LABEL_KEYS: Record<string, TranslationKey> = Object.fromEntries(
  NAV_GROUPS.flatMap((group) => group.items).map((item) => [item.id, item.labelKey])
);

function labelKeyOf(tab: SettingsTab): TranslationKey {
  return TAB_LABEL_KEYS[tab] ?? "settings.menu.generalLabel";
}

/** 一个设置窗口：左导航 + 右内容。各设置页原样嵌进来，壳由这里统一。 */
export function SettingsCenter({
  tab,
  onTabChange,
  onClose,
  sessionId,
  cwd,
  onModelsChanged,
}: SettingsCenterProps) {
  const { t } = useI18n();
  /**
   * 整窗「恢复默认设置」（搬自 t3 设置页右上角）：
   * 只重置**本机偏好**——应用设置 + Pi 设置 + 界面缩放。
   * 不碰 sidebar-preferences（那是用户加的项目本身，删了等于丢数据）。
   */
  const [resetArmed, setResetArmed] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetDone, setResetDone] = useState(false);
  const [panelKey, setPanelKey] = useState(0);

  const restoreDefaults = async () => {
    if (resetting) return;
    if (!resetArmed) {
      setResetArmed(true);
      return;
    }
    setResetArmed(false);
    setResetting(true);
    try {
      await Promise.all([
        fetch("/api/settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reset: true }),
        }),
        fetch("/api/desktop-settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reset: true }),
        }),
      ]);
      window.localStorage.removeItem(UI_SCALE_STORAGE_KEY);
      applyUiScale(1);
      window.dispatchEvent(
        new CustomEvent("piforge:in-app-notifications", { detail: { enabled: true } })
      );
      setResetDone(true);
      // 重挂面板：各页自己重新拉一遍设置，不用手抄刷新逻辑。
      setPanelKey((key) => key + 1);
    } finally {
      setResetting(false);
    }
  };
  const [query, setQuery] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const [hits, setHits] = useState<Array<{ label: string; tab: SettingsTab }>>([]);

  /* 记住上一次看的页：下次直接从齿轮打开时回到这里。 */
  useEffect(() => {
    try {
      window.localStorage.setItem("piforge.settings.lastTab", tab);
    } catch {
      // 隐私模式下写不了 localStorage，不影响使用。
    }
  }, [tab]);

  const close = useCallback(() => {
    onModelsChanged?.();
    onClose();
  }, [onModelsChanged, onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  /**
   * 内容搜索跨页：每开过一页就把它的 `.settings-row-label` 记进缓存，之后搜任意页都能命中。
   *
   * 为什么不做成静态索引：索引会和页面改动一起腐烂；为什么要缓存而不是全量挂载：
   * 11 个面板同时挂起来每个都会打自己的 API。走过的页才有结果，是这里明确的取舍。
   * 收起状态的可折叠分组里没有 DOM，所以搜不到 —— 也一并接受。
   */
  const rowIndexRef = useRef(new Map<SettingsTab, string[]>());
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    rowIndexRef.current.set(
      tab,
      Array.from(root.querySelectorAll<HTMLElement>(".settings-row-label")).map(
        (node) => node.textContent?.trim() ?? ""
      )
    );
  }, [tab, panelKey]);

  useEffect(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      setHits([]);
      return;
    }
    const found: Array<{ label: string; tab: SettingsTab }> = [];
    for (const [hitTab, labels] of rowIndexRef.current) {
      for (const label of labels) {
        if (label && label.toLowerCase().includes(needle)) found.push({ label, tab: hitTab });
      }
    }
    setHits(found.slice(0, 12));
  }, [query, tab]);

  const scrollToLabel = useCallback((label: string) => {
    const node = Array.from(
      bodyRef.current?.querySelectorAll<HTMLElement>(".settings-row-label") ?? []
    ).find((entry) => entry.textContent?.trim() === label);
    const row = node?.closest(".settings-row");
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    row.classList.add("settings-row-flash");
    window.setTimeout(() => row.classList.remove("settings-row-flash"), 1200);
  }, []);

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return NAV_GROUPS.map((group) => ({
      title: t(group.titleKey),
      items: group.items
        .map((item) => ({ ...item, label: t(item.labelKey) }))
        .filter((item) => !needle || item.label.toLowerCase().includes(needle)),
    })).filter((group) => group.items.length > 0);
  }, [query, t]);

  const currentLabel = useMemo(() => {
    const item = NAV_GROUPS.flatMap((group) => group.items).find((entry) => entry.id === tab);
    return item ? t(item.labelKey) : "";
  }, [tab, t]);

  let panel: ReactNode = null;
  switch (tab) {
    case "general":
      panel = <GeneralSettingsModal sessionId={sessionId} cwd={cwd} onClose={close} />;
      break;
    case "appearance":
      // 外观页是直接铺内容的（没有自己的外壳滚动区），得由中心给它一个滚动容器，
      // 否则 .settings-center-body 的 overflow:hidden 会把「界面」以下整段切掉。
      panel = (
        <div className="settings-center-scroll">
          <AppearanceSettingsSection />
        </div>
      );
      break;
    case "skills":
      panel = <SkillsConfig cwd={cwd ?? ""} onClose={close} />;
      break;
    case "mcp":
      panel = <McpSettingsModal cwd={cwd ?? ""} onClose={close} />;
      break;
    case "auto":
      panel = <AutoRoutingConfig onClose={close} />;
      break;
    case "aux":
      panel = <AuxModelsConfig onClose={close} />;
      break;
    case "scene":
      panel = <SceneConfig onClose={close} />;
      break;
    case "dev":
      panel = <DevEnvironmentConfig onClose={close} />;
      break;
    case "providers":
      panel = <CustomProvidersConfig onClose={close} />;
      break;
    case "about":
      panel = (
        <div className="settings-center-scroll">
          <AboutSettingsSection />
        </div>
      );
      break;
    case "plugins":
      panel = <PluginsConfig onClose={close} />;
      break;
    case "extensions":
      panel = (
        <ExtensionsConfigModal
          isOpen
          cwd={cwd ?? undefined}
          initialTab="extensions"
          onClose={close}
        />
      );
      break;
    case "models":
      panel = <ModelsConfig onClose={close} />;
      break;
  }

  return (
    <div
      className="ui-dialog-backdrop settings-center-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("workbench.settings")}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="settings-center">
        <nav className="settings-center-nav" aria-label={t("workbench.settings")}>
          <input
            className="settings-center-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("common.search")}
            aria-label={t("common.search")}
          />
          {hits.length > 0 && (
            <div>
              <div className="settings-center-nav-group">{t("settings.search.hits")}</div>
              {hits.map((hit) => (
                <button
                  key={`${hit.tab}:${hit.label}`}
                  type="button"
                  className="settings-center-nav-item"
                  onClick={() => {
                    if (hit.tab === tab) {
                      scrollToLabel(hit.label);
                      return;
                    }
                    onTabChange(hit.tab);
                    // 目标页刚换上来还没有 DOM，等这一帧渲染完再滚。
                    window.setTimeout(() => scrollToLabel(hit.label), 60);
                  }}
                >
                  {hit.label}
                  {hit.tab !== tab && ` · ${t(labelKeyOf(hit.tab))}`}
                </button>
              ))}
            </div>
          )}
          {groups.map((group) => (
            <div key={group.title}>
              <div className="settings-center-nav-group">{group.title}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onTabChange(item.id)}
                  aria-current={item.id === tab ? "true" : undefined}
                  className="settings-center-nav-item"
                >
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="settings-center-main">
          <header className="settings-center-bar">
            <div className="settings-center-crumb">
              {t("workbench.settings")}
              <span aria-hidden="true"> / </span>
              <b>{currentLabel}</b>
            </div>
            <div className="settings-center-actions">
              <button
                type="button"
                onClick={() => void restoreDefaults()}
                disabled={resetting}
                title={t("settings.resetAll.hint")}
                className={`settings-reset-link${resetArmed ? " is-armed" : ""}`}
              >
                {resetArmed
                  ? t("settings.resetAll.confirm")
                  : resetDone
                    ? t("settings.resetAll.done")
                    : t("settings.resetAll.label")}
              </button>
              <button
                type="button"
                onClick={close}
                aria-label={t("common.close")}
                title={t("common.close")}
                className="settings-shell-close"
              >
                <X size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
          </header>
          <div className="settings-center-body" ref={bodyRef} key={panelKey}>
            {panel}
          </div>
        </div>
      </div>
    </div>
  );
}
