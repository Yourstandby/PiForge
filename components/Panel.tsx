"use client";

import type { ReactNode } from "react";

/**
 * 侧栏 / 浮层卡片的两个基底：Panel（卡片）与 PanelRow（行）。
 *
 * 存在的理由只有一个：把度量钉死。此前面板里 11.5px / 11px / 10.5px / 10px 混着用、
 * 行高与图标宽度各行其是，于是"看起来像没对齐"。这里的数字是唯一来源：
 *
 *   卡片：圆角 12、内边距 12（行自带左右 10）、边框 #E7E9EE、一层阴影
 *   行  ：高 28、左图标列 16、文字 12 / 辅助 11 / 极辅 10、hover #F5F7FA、选中 #EEF3FB
 *   分隔：靠留白与 hover，不用横线（横线会把卡片切成一块块碎片）
 */

export function Panel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`rounded-xl border border-[#E7E9EE] bg-white p-1.5 text-[12px] text-[#1F2328] shadow-[0_1px_2px_rgba(16,24,40,0.06)] ${className}`}
    >
      {children}
    </div>
  );
}

export function PanelHeader({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  return (
    <div className="flex h-7 items-center gap-1.5 pl-2.5 pr-1.5">
      <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-[#1F2328]">{children}</div>
      {trailing}
    </div>
  );
}

type PanelRowProps = {
  icon?: ReactNode;
  children: ReactNode;
  /** 右侧单一 trailing：数值 / 徽标 / chevron，同一行别塞两种。 */
  trailing?: ReactNode;
  onClick?: () => void;
  /** 外链行（PR / 仓库）：渲染成 <a>，同一套度量。 */
  href?: string;
  selected?: boolean;
  disabled?: boolean;
  title?: string;
};

export function PanelRow({ icon, children, trailing, onClick, href, selected = false, disabled = false, title }: PanelRowProps) {
  const base =
    "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1A5FB4]/40";
  const tone = selected ? "bg-[#EEF3FB] text-[#1F2328]" : "text-[#3D444D]";
  const interactive = onClick && !disabled ? "cursor-pointer hover:bg-[#F5F7FA]" : "";
  const className = `${base} ${tone} ${interactive} ${disabled ? "opacity-40" : ""}`;

  const content = (
    <>
      <span className="flex w-4 shrink-0 items-center justify-center text-[#6E7781]">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing ? <span className="shrink-0 text-[11px] text-[#6E7781]">{trailing}</span> : null}
    </>
  );

  if (href) {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={className} title={title}>
        {content}
      </a>
    );
  }
  if (!onClick) {
    return (
      <div className={className} title={title}>
        {content}
      </div>
    );
  }
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={className} title={title}>
      {content}
    </button>
  );
}

/** 行内的次级说明（展开后的明细）：左边留出图标列，字号 10，等宽数字。 */
export function PanelDetail({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-0.5 py-0.5 pl-8 pr-2 text-[10px] text-[#6E7781]">{children}</div>;
}
