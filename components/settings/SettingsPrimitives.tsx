"use client";

import type { ReactNode } from "react";

/**
 * 设置页结构原语，参数对齐 t3code 设置页：
 * 分组卡 12px 圆角 + 发丝分隔；行是 1fr/auto 两列、32px 间距、12px/16px 内边距；
 * 标题 14px/500，说明 12px/1.5 弱化色（具体数值都在 globals.css 的 .settings-* 里）。
 */

export function SettingsSectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="settings-section-title">{children}</h2>;
}

export function SettingsRow({
  label,
  hint,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="min-w-0">
        <div className="settings-row-label">{label}</div>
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
