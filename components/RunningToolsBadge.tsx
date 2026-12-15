"use client";

import { useI18n } from "./I18nProvider";

import { useMemo } from "react";

type RunningTool = { id?: string; name: string };

/**
 * 「正在跑什么」的唯一一处渲染（输入框上方，和「本轮产出」那条并排）。
 *
 * 数据源是 `useAgentSession().agentPhase`（由 pi 的 `tool_execution_start/end`
 * 按 toolCallId 增删），所以 read/write 这种**毫秒级**工具也会如实出现，不依赖
 * 工具卡是否还在流式、也不依赖"模型是否已开始写最终回复"。
 *
 * 布局：**一个工具一个徽章**，横着并排铺一行，不做 `read, write, bash` 那种
 * 合并文案——每个工具自己的颜色才看得出来"现在同时在跑几个"。
 */
export function RunningToolsBadge({
  tools,
  className = "",
  max = 3,
}: {
  tools?: RunningTool[] | null;
  /** 位置相关的布局类（间距 / shrink / 最大宽度）。 */
  className?: string;
  /** 最多并排几个徽章，其余折成 +N。 */
  max?: number;
}) {
  const { t } = useI18n();
  const names = useMemo(() => {
    const seen = new Set<string>();
    for (const tool of tools ?? []) {
      const name = tool?.name?.trim();
      if (name) seen.add(name);
    }
    return Array.from(seen);
  }, [tools]);

  if (names.length === 0) return null;

  const shown = names.slice(0, max);
  const rest = names.length - shown.length;

  return (
    <div
      className={`flex min-w-0 shrink flex-nowrap items-center gap-1 ${className}`}
      title={t("runningTools.title", { names: names.join(" · ") })}
    >
      {shown.map((name) => (
        <RunningToolChip key={name} name={name} />
      ))}      {rest > 0 && (
        <span className="shrink-0 px-1 font-mono text-[10px] text-ink-faint">+{rest}</span>
      )}
    </div>
  );
}

function RunningToolChip({ name }: { name: string }) {
  return (
    <div
      role="status"
      aria-label={`running: ${name}`}
      className="flex min-w-0 shrink items-center gap-1.5 rounded-full border border-accent/15 bg-accent/[0.06] py-[2px] pl-1.5 pr-2 text-[10px] leading-[14px] text-accent-strong"
    >
      <span aria-hidden="true" className="relative flex h-1.5 w-1.5 shrink-0">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-accent" />
      </span>
      <span className="min-w-0 max-w-[160px] truncate font-mono">{name}</span>
    </div>
  );
}

export default RunningToolsBadge;
