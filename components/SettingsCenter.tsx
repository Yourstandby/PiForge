"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Blocks,
  Cpu,
  GitBranch,
  Layers,
  Plug,
  Puzzle,
  Route,
  Server,
  Settings2,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "./I18nProvider";
import { GeneralSettingsModal } from "./GeneralSettingsModal";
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
  | "skills"
  | "models"
  | "extensions"
  | "auto"
  | "aux"
  | "scene"
  | "mcp"
  | "dev"
  | "providers"
  | "plugins";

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
  items: Array<{ id: SettingsTab; labelKey: TranslationKey; icon: typeof Cpu }>;
}> = [
  {
    titleKey: "settings.menu.groupModels",
    items: [
      { id: "models", labelKey: "settings.menu.modelsLabel", icon: Cpu },
      { id: "auto", labelKey: "settings.menu.autoLabel", icon: Route },
      { id: "aux", labelKey: "settings.menu.auxLabel", icon: GitBranch },
      { id: "scene", labelKey: "settings.menu.sceneLabel", icon: Layers },
      { id: "providers", labelKey: "settings.menu.providerLabel", icon: Plug },
    ],
  },
  {
    titleKey: "settings.menu.groupExtensions",
    items: [
      { id: "plugins", labelKey: "settings.menu.pluginsLabel", icon: Puzzle },
      { id: "extensions", labelKey: "settings.menu.extensionsLabel", icon: Blocks },
      { id: "mcp", labelKey: "settings.menu.mcpLabel", icon: Server },
      { id: "skills", labelKey: "settings.menu.skillsLabel", icon: Sparkles },
    ],
  },
  {
    titleKey: "settings.menu.groupApp",
    items: [
      { id: "general", labelKey: "settings.menu.generalLabel", icon: Settings2 },
      { id: "dev", labelKey: "settings.menu.devLabel", icon: Terminal },
    ],
  },
];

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
  const [query, setQuery] = useState("");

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
                  <item.icon size={14} strokeWidth={1.75} aria-hidden="true" />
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
            <button
              type="button"
              onClick={close}
              aria-label={t("common.close")}
              title={t("common.close")}
              className="settings-shell-close"
            >
              <X size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </header>
          <div className="settings-center-body">{panel}</div>
        </div>
      </div>
    </div>
  );
}
