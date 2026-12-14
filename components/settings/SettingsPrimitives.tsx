"use client";

import type { ReactNode } from "react";
import { Undo2 } from "lucide-react";

/**
 * 设置页结构原语，参数对齐 t3code 设置页：
 * 分组卡 12px 圆角 + 发丝分隔；行是 1fr/auto 两列、32px 间距、12px/16px 内边距；
 * 标题 14px/500，说明 12px/1.5 弱化色（具体数值都在 globals.css 的 .settings-* 里）。
 */

export function SettingsSectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="settings-section-title">{children}</h2>;
}

/** 行级「恢复默认」按钮（搬自 t3code 的 SettingResetButton）：默认藏起来，行 hover/聚焦才出现。 */
export function SettingsResetButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="settings-reset-button"
    >
      <Undo2 size={12} strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}

export function SettingsRow({
  label,
  hint,
  onReset,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  /** 传了就在标题旁显示「恢复默认」小按钮。 */
  onReset?: { label: string; onClick: () => void };
  children?: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="min-w-0">
        <div className="settings-row-title">
          <div className="settings-row-label">{label}</div>
          {onReset && <SettingsResetButton label={onReset.label} onClick={onReset.onClick} />}
        </div>
        {hint && <p className="settings-row-hint">{hint}</p>}
      </div>
      {children !== undefined && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

export function SettingsSegmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: ReadonlyArray<{ label: string; value: T }>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="settings-segmented" role="group">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className="settings-segment"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SettingsToggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      onClick={() => onChange(!checked)}
      className="settings-toggle"
    />
  );
}

export function SettingsButton({
  variant = "ghost",
  children,
  onClick,
  disabled,
  title,
}: {
  variant?: "ghost" | "primary" | "danger";
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`settings-button settings-button--${variant}`}
    >
      {children}
    </button>
  );
}
