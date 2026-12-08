"use client";

import type { CollabAgent } from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";

/**
 * 「正在干活」提示条：贴在输入框上方，不在对话流里插行。
 *
 * 四条设计约束（都是踩过的坑）：
 *  1. 必须能看出是「在跑」还是「卡死」—— 所以每一位自带时长、在走且停滞会变红。
 *     只画个转圈动画分不出这两种，动画永远在转。
 *  2. 不抢阅读 —— 不插进流里、不自动展开工具明细，一行说清谁在做什么。
 *  3. 停止入口常驻，且必须绑在具体的人身上 —— 一个不知道停谁的「停止」等于让人不敢点。
 *  4. 数字必须是真的 —— 超过摊开上限时显式给「+N」，不能把 7 个在跑说成 4 个。
 */

/** 多久没有新轮次算停滞。工具调用之间常有几十秒静默，阈值低了会误报。 */
const STALL_MS = 90_000;

/** 一行最多摊开几位；再多折成「另有 N 个」。 */
const MAX_ROWS = 4;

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
    }));
}

export function ActivityBar({
  agents,
  onStop,
  stopping,
  onFocusAgent,
}: {
  agents: readonly ActivityAgent[];
  /* 这里没有 now：每位自带 lastAt，由 pickActiveAgents 按当前时刻算好。
     上一版整条只印一个最长时长，多席位时没人知道那个数字是谁的。 */
  /** 中断这一位；不给就只显示状态。 */
  onStop?: (agentId: string) => void;
  stopping?: boolean;
  onFocusAgent?: (agentId: string) => void;
}) {
  const { t } = useI18n();
  if (agents.length === 0) return null;

  const anyStalled = agents.some((agent) => agent.lastAt >= STALL_MS);
  /* 只摊开前几位，但人数用全量 —— 折叠不该把「7 个在跑」读成「4 个」。 */
  const shown = agents.slice(0, MAX_ROWS);
  const hidden = agents.length - shown.length;

  return (
    <div className="activity-bar" data-stalled={anyStalled ? "true" : "false"}>
      <span className="activity-dot" aria-hidden="true" />
      {/* 朗读区只挂在人数上：时长每秒都在变，整条 live 会把读屏器刷满，而人数变化才是需要通知的事。 */}
      <span className="activity-count" role="status" aria-live="polite">
        {t("collab.activity.running", { count: String(agents.length) })}
      </span>
      <ul className="activity-list">
        {shown.map((agent) => {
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
              <span className="activity-task" title={agent.task}>
                {agent.task}
              </span>
              {isStalled && <span className="activity-flag">{t("collab.activity.stalled")}</span>}
              {/* 每位一个时长：整条只给「最长的一个」时，多席位下那个数字到底是谁的没人知道。 */}
              <span className="activity-elapsed" aria-hidden="true" title={t("collab.activity.elapsedHint")}>
                {formatElapsed(agent.lastAt)}
              </span>
              {onStop && (
                <button
                  type="button"
                  className="activity-stop"
                  disabled={stopping}
                  onClick={() => onStop(agent.id)}
                  title={t("collab.activity.stopHint")}
                  aria-label={t("collab.activity.stopOne", { name: agent.name })}
                >
                  {stopping ? t("collab.activity.stopping") : t("collab.activity.stop")}
                </button>
              )}
            </li>
          );
        })}
        {hidden > 0 && (
          <li className="activity-more">
            {t("collab.activity.more", { count: String(hidden) })}
          </li>
        )}
      </ul>
    </div>
  );
}

export { formatElapsed, STALL_MS };
