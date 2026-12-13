"use client";

import type { Element } from "hast";
import { Check, Copy } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { useI18n } from "@/components/I18nProvider";
import { serializeTable, type TableCopyFormat } from "@/lib/markdown/t3/tableCopy";

/**
 * 表格：横向滚动 + 复制（Markdown / CSV / HTML）。
 *
 * 移植自 t3code `apps/web/src/components/chat/MarkdownTable.tsx`（MIT License,
 * Copyright (c) 2026 T3 Tools Inc.）。没有搬的：`ScrollArea`（换成 CSS 的 overflow + 右缘渐隐）、
 * `Menu` / `SharedTooltipTrigger` 那套 ui 组件、PNG 复制（依赖离屏渲染）、
 * 「复制为聊天格式」（HTML + 纯文本双写，PiForge 没有聊天软件目标）。
 *
 * 复制内容直接从 hast 节点序列化：同一棵渲染树，不再从 DOM 里反查，纯函数可测。
 */
export function T3MarkdownTable({
  node,
  children,
  ...props
}: ComponentProps<"table"> & { node?: Element; children?: ReactNode }) {
  const { t } = useI18n();
  const [copiedFormat, setCopiedFormat] = useState<TableCopyFormat | null>(null);
  const [open, setOpen] = useState(false);

  const copy = async (format: TableCopyFormat) => {
    if (!node) return;
    try {
      await navigator.clipboard.writeText(serializeTable(node, format));
      setCopiedFormat(format);
      setOpen(false);
      setTimeout(() => setCopiedFormat(null), 1200);
    } catch {
      /* 剪贴板不可用（无权限 / 非安全上下文） */
    }
  };

  const menuItems: ReadonlyArray<{ format: TableCopyFormat; label: string }> = [
    { format: "markdown", label: t("markdown.table.copyMarkdown") },
    { format: "csv", label: t("markdown.table.copyCsv") },
    { format: "html", label: t("markdown.table.copyHtml") },
  ];

  return (
    <div className="markdown-table-container">
      {/* 宽表在窄面板里横向滚动；右缘渐隐提示还有内容 */}
      <div className="markdown-table-scroll">
        <table {...props}>{children}</table>
      </div>
      {node ? (
        <div className="markdown-table-actions">
          <button
            type="button"
            aria-label={copiedFormat ? t("markdown.table.copied") : t("markdown.table.copy")}
            title={copiedFormat ? t("markdown.table.copied") : t("markdown.table.copy")}
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="markdown-table-copy"
          >
            {copiedFormat ? <Check size={11} strokeWidth={2.4} /> : <Copy size={11} strokeWidth={1.9} />}
          </button>
          {open ? (
            <div className="markdown-table-menu" role="menu">
              {menuItems.map((item) => (
                <button
                  key={item.format}
                  type="button"
                  role="menuitem"
                  onClick={() => void copy(item.format)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
