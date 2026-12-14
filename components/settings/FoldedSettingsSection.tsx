"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";

/**
 * 可折叠的设置分组（搬自 t3code 的 FoldedSettingsSection）：
 * 默认收起；标题 + chevron 一行，展开后是一张 settings-group 卡。
 */
export function FoldedSettingsSection({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  title: ReactNode;
  summary?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();

  return (
    <section className="settings-section">
      <button
        type="button"
        className="settings-fold-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <h2 className="settings-section-title">{title}</h2>
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
        {!open && summary && <span className="settings-fold-summary">{summary}</span>}
      </button>
      {open && (
        <div id={panelId} className="settings-group">
          {children}
        </div>
      )}
    </section>
  );
}
