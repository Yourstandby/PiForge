"use client";

import type { CollabAgent } from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";

/**
 * 「正在干活」提示条：贴在输入框上方，不在对话流里插行。
 *
 * 三条设计约束（都是踩过的坑）：
 *  1. 必须能看出是「在跑」还是「卡死」—— 所以显示的时长每 30s 变一次，且停滞会变红。
 *     只画个转圈动画分不出这两种，动画永远在转。
 *  2. 不抢阅读 —— 不插进流里、不自动展开工具明细，一行说清谁在做什么。
 *  3. 停止入口常驻 —— 人不敢点的等待等于死等。
 */

/** 多久没有新轮次算停滞。工具调用之间常有几十秒静默，阈值低了会误报。 */
const STALL_MS = 90_000;

/** 时长给人读的写法：42s / 3m12s / 1h04m。 */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return total + "s";
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return minutes + "m" + String(seconds).padStart(2, "0") + "s";
  const hours = Math.floor(minutes / 60);
  return hours + "h" + String(minutes % 60).padStart(2, "0") + "m";
}

export type ActivityAgent = {
  id: string;
  name: string;
  task: string;
  /** 距这一位最近一次活动的毫秒数（turns 变化或刚开始）。 */
  lastAt: number;
};

/** 从视图里挑出真正在跑的席位：占位席位和终态的都不算。 */
export function pickActiveAgents(
  agents: readonly CollabAgent[],
  now: number,
): ActivityAgent[] {
  return agents
    .filter((agent) => !agent.placeholder && (agent.status === "working" || agent.status === "thinking"))
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      task: agent.task,
      /* 没有独立心跳时用 startedAt 兜底：至少时长是真的在走。 */
      lastAt: Math.max(0, now - agent.startedAt),
    }))
    .slice(0, 4);
}

export function ActivityBar({
  agents,
  now,
  onStop,
  stopping,
  onFocusAgent,
}: {
  agents: readonly ActivityAgent[];
  now: number;
  /** 中断这一位；不给就只显示状态。 */
  onStop?: (agentId: string) => void;
  stopping?: boolean;
  onFocusAgent?: (agentId: string) => void;
}) {
  const { t } = useI18n();
  if (agents.length === 0) return null;

  const stalled = agents.filter((agent) => agent.lastAt >= STALL_MS);
  const longest = Math.max(...agents.map((agent) => agent.lastAt));

  return (
    <div className="activity-bar" data-stalled={stalled.length > 0 ? "true" : "false"} role="status" aria-live="polite">
      <span className="activity-dot" aria-hidden="true" />
      <span className="activity-count">{t("collab.activity.running", { count: String(agents.length) })}</span>
      <ul className="activity-list">
        {agents.map((agent) => {
          const isStalled = agent.lastAt >= STALL_MS;
          return (
            <li key={agent.id} className="activity-agent" data-stalled={isStalled ? "true" : "false"}>
              <button
                type="button"
                className="activity-name"
                onClick={() => onFocusAgent?.(agent.id)}
                title={agent.task}
              >
                {agent.name}
              </button>
              <span className="activity-task">{agent.task}</span>
              {isStalled && <span className="activity-flag">{t("collab.activity.stalled")}</span>}
            </li>
          );
        })}
      </ul>
      <span className="activity-elapsed" title={t("collab.activity.elapsedHint")}>
        {formatElapsed(longest)}
      </span>
      {onStop && (
        <div className="seg seg-xs">
          <button
            type="button"
            disabled={stopping}
            onClick={() => onStop(stalled[0]?.id ?? agents[0]!.id)}
            title={t("collab.activity.stopHint")}
          >
            {stopping ? t("collab.activity.stopping") : t("collab.activity.stop")}
          </button>
        </div>
      )}
    </div>
  );
}

export { formatElapsed, STALL_MS };
