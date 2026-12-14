"use client";

import { X } from "lucide-react";
import { McpConfigContent } from "./McpConfigModal";
import { ModalSurface } from "./ModalSurface";
import { useI18n } from "./I18nProvider";

/**
 * 设置菜单 →「MCP 服务器」的独立入口。
 *
 * 面板壳和其它设置页同一套 .settings-shell（放进设置中心后由中心压平）；
 * ModalSurface 直接当壳用，别再套一层 div —— 多一层会让中心那条压平规则打不中。
 */
export function McpSettingsModal({ cwd, onClose }: { cwd: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <ModalSurface
      ariaLabelledBy="mcp-settings-title"
      panelClassName="t-modal is-open settings-shell settings-shell--tall"
    >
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
    </ModalSurface>
  );
}

export default McpSettingsModal;
