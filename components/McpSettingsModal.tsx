"use client";

import { X } from "lucide-react";
import { McpConfigContent } from "./McpConfigModal";
import { ModalSurface } from "./ModalSurface";
import { useI18n } from "./I18nProvider";

/**
 * 设置菜单 →「MCP 服务器」的独立入口。
 *
 * 以前这个分支没有任何调用方（settingsModal 里有 "mcp"，菜单里没有对应项），
 * MCP 只能从「扩展」页的 tab 进去，等于两层藏。现在菜单直接可达，
 * 页面外壳也换成和常规 / 模型同一套 .settings-shell。
 */
export function McpSettingsModal({ cwd, onClose }: { cwd: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <ModalSurface ariaLabelledBy="mcp-settings-title">
      <div className="settings-shell settings-shell--tall">
        <div className="settings-shell-header">
          <span id="mcp-settings-title" className="settings-shell-title">
            {t("settings.mcp.title")}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="settings-shell-close"
          >
            <X size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <div className="settings-shell-body settings-shell-body--flush">
          <McpConfigContent cwd={cwd} />
        </div>
      </div>
    </ModalSurface>
  );
}

export default McpSettingsModal;
