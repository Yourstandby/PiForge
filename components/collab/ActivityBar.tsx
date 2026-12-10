"use client";

import type { CollabAgent } from "@/lib/collab/model";
import type { ProgressPhase } from "@/lib/collab/progress";
import type { AgentStage } from "@/lib/collab/stage";
import { stageOf } from "@/lib/collab/stage";
import type { TranslationKey } from "@/lib/i18n";
import type { PlanStrip } from "@/lib/collab/plan-strip";
import { PLAN_DOTS_MAX } from "@/lib/collab/plan-strip";
import { useI18n } from "../I18nProvider";

/** 阶段徽标文案：颜色与措辞都由阶段决定，组件不再各自判断。 */
const STAGE_KEY: Record<AgentStage, TranslationKey> = {
  thinking: "collab.stage.thinking",
  tools: "collab.stage.tools",
  waiting: "collab.stage.waiting",
  writing: "collab.stage.writing",
  stalled: "collab.stage.stalled",
};

/**
 * 「正在干活」提示条：贴在输入框上方，不在对话流里插行。
 *
 * 四条设计约束（都是踩过的坑）：
 *  1. 必须能看出是「在跑」还是「卡死」—— 所以每一位分两个时长：本轮已跑多久
 *     （只增）与「距最近一次活动多久」（会清零）。判定停滞只看后者。
 *     只画个转圈动画分不出这两种，动画永远在转。
 *
 *     上一版把「本轮已跑时长」当成心跳，一轮跑满 90s 就永久变红，还把已跑时长
 *     直接印成 elapsed ——— 于是出现过「4990h55m · 可能卡住」这种不可能存在的读数。
 *  2. 不抢阅读 —— 不插进流里、不自动展开工具明细，一行说清谁在做什么。
 *  3. 停止入口常驻，且必须绑在具体的人身上 —— 一个不知道停谁的「停止」等于让人不敢点。
 *  4. 数字必须是真的 —— 超过摊开上限时显式给「+N」，不能把 7 个在跑说成 4 个。
 */

/** 多久没有任何新活动算停滞。工具调用之间常有几十秒静默，阈值低了会误报。 */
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
  /** 距这一位最近一次活动（新工具/新思考）的毫秒数：停滞判定只认它。 */
  quietMs: number;
  /** 这一轮已经跑了多久：只增，不参与停滞判定。 */
  elapsedMs: number;
  /** 此刻处在哪个阶段（由事实推出，见 lib/collab/stage.ts）。 */
  stage: AgentStage;
  /** 当前动作：最近一条工具调用的一句话摘要；没有就退回任务描述。 */
  action: string | null;
  /** 自己派出去、还在跑的下属数量（waiting 阶段用它说话）。 */
  waitingChildren: number;
};

/** 从视图里挑出真正在跑的席位：占位席位和终态的都不算。 */
/**
 * 挑出真正在跑的席位，并算出「阶段 + 当前动作」。
 *
 * latest 来自 latestToolByAgent（每个人最近一次工具调用）：有了它，状态条才能
 * 说「正在读 subagents.ts」而不是把任务描述再念一遍 —— 后者从头到尾不变，
 * 看不出到底是活着还是在复读。
 */
export function pickActiveAgents(
  agents: readonly CollabAgent[],
  now: number,
  options: {
    latest?: Record<string, { text: string; at: number }>;
    /** 主 Agent 是否正在出字（进行中气泡有内容）。 */
    streaming?: boolean;
  } = {},
): ActivityAgent[] {
  return agents
    .filter((agent) => !agent.placeholder && (agent.status === "working" || agent.status === "thinking"))
    .map((agent) => {
      /* 0 表示「从没动过」：那时用 startedAt 兜底，别让刚派下来的活一上线就是红的。 */
      const beat = agent.lastActiveAt > 0 ? agent.lastActiveAt : agent.startedAt;
      return {
        id: agent.id,
        name: agent.name,
        task: agent.task,
        quietMs: beat > 0 ? Math.max(0, now - beat) : 0,
        elapsedMs: agent.startedAt > 0 ? Math.max(0, now - agent.startedAt) : 0,
        stage: stageOf({
          status: agent.status,
          runningTools: Math.max(0, agent.toolTotal - agent.toolDone),
          streaming: agent.seat === "parent" && options.streaming === true,
          quietMs: beat > 0 ? Math.max(0, now - beat) : 0,
          /* 它派出去、还在跑的下属：有就说明这一位在「等活」，不是「在思考」。 */
          waitingChildren: agents.filter(
            (child) =>
              child.parentId === agent.id &&
              !child.placeholder &&
              (child.state === "active" || child.status === "working" || child.status === "thinking"),
          ).length,
        }),
        action: options.latest?.[agent.id]?.text ?? null,
        waitingChildren: agents.filter(
          (child) =>
            child.parentId === agent.id &&
            !child.placeholder &&
            (child.state === "active" || child.status === "working" || child.status === "thinking"),
        ).length,
      };
    });
}

/** 停滞 = 既在跑、又超过阈值没有新活动（由 quietMs 单独判定，与已跑时长无关）。 */
export function isStalled(agent: ActivityAgent): boolean {
  return agent.quietMs >= STALL_MS;
}

/**
 * 「我刚发的那条，主 Agent 接住了没」的一段声明。
 *
 * 和下面那些在跑的席位是同一件事的两段：接手（还没有任何可见活动）先说一句
 * 「已交给谁、正在做什么」，跑起来之后由真实席位接管。少了这一句，人从发出消息
 * 到第一行工具出现之间是纯空白 —— 那段最容易让人以为没发出去，于是再发一遍。
 */
export type ActivityHandoff = {
  /** 接手的人是谁（主 Agent 一般叫 Director）。 */
  name: string;
  /** 它在做什么（「正在读黑板、拆解任务」），事实来源由父层提供。 */
  note: string;
  /** 已经交给它多久了（毫秒）：没有秒数的等待会被读成「卡住」。 */
  waitedMs: number;
};

/**
 * 阶段条：把「已发 / 在跑 / 拆出 N 条 / 谁接了」摊成一行，补上原来那段纯空白。
 *
 * 为什么不用转圈动画：动画永远在转，分不出「在跑」和「卡死」。阶段条每一步都带
 * 可核对的事实（拆了几条、几个席位认领了几条），慢的时候还能标红说慢在哪一段。
 */
export type ProgressStrip = {
  phase: ProgressPhase;
  /** 派发后等了多久（毫秒）：阶段条上统一的那个数字。 */
  waitedMs: number;
  taskCount: number;
  taskDone: number;
  claimedSeats: number;
  activeSeats: number;
  /** 慢，但不是错：超过该阶段的预算。 */
  stale: boolean;
};


/* 步骤条的派生在 lib/collab/plan-strip.ts（纯函数、有单测）：组件里算它就会和
   「阶段条」「已交给谁」各自判断"还在不在推进"。这里只负责画。 */

const PHASE_STEPS: readonly { phase: ProgressPhase; key: string }[] = [
  { phase: "waking", key: "collab.progress.step.waking" },
  { phase: "reading", key: "collab.progress.step.reading" },
  { phase: "decomposed", key: "collab.progress.step.decomposed" },
  { phase: "working", key: "collab.progress.step.working" },
];

function ProgressBar({
  progress,
  queued,
  plan,
}: {
  progress: ProgressStrip;
  queued: number;
  plan?: PlanStrip | null;
}) {
  const { t } = useI18n();
  const index = Math.max(0, PHASE_STEPS.findIndex((step) => step.phase === progress.phase));
  const current = PHASE_STEPS[index];
  return (
    <div className="activity-progress" data-stale={progress.stale ? "true" : "false"} data-phase={progress.phase}>
      <ol className="activity-steps" aria-hidden="true">
        {PHASE_STEPS.map((step, at) => (
          <li
            key={step.phase}
            className="activity-step"
            data-state={at < index ? "done" : at === index ? "current" : "todo"}
            title={t(step.key as never)}
          />
        ))}
      </ol>
      <span className="activity-phase" role="status" aria-live="polite">
        {current ? t(current.key as never) : null}
      </span>
      {/*
        计划步骤：派发阶段的四个点回答「叫醒到没」，这组点回答「活做到哪一步」。
        两件事同时需要 —— 只有前者时，长任务的几分钟里进度条一直停在「Working」。
        标题截断由 CSS 做：这里把全文放进 title，不替它决定显示多长。
      */}
      {plan && plan.total > 0 ? (
        <span
          className="activity-plan"
          data-stalled={plan.stalled ? "true" : "false"}
          title={plan.current ?? t("collab.plan.strip.done", { total: String(plan.total) })}
        >
          <ol className="activity-plan-dots" aria-hidden="true">
            {Array.from({ length: Math.min(plan.total, PLAN_DOTS_MAX) }, (_, at) => (
              <li
                key={at}
                className="activity-plan-dot"
                data-state={at < plan.settled ? "done" : at === plan.settled ? "current" : "todo"}
              />
            ))}
          </ol>
          <span className="activity-plan-text">
            {t("collab.plan.strip", {
              done: String(Math.min(plan.settled, plan.total)),
              total: String(plan.total),
            })}
          </span>
          {plan.current ? <span className="activity-plan-now">{plan.current}</span> : null}
        </span>
      ) : null}
      {/* 拆解结果：0 条时不出这一格 —— 「拆出 0 条」和「还没拆」是两回事。 */}
      {progress.taskCount > 0 && (
        <span className="activity-tasks">
          {t("collab.progress.tasks", {
            count: String(progress.taskCount),
            done: String(progress.taskDone),
          })}
        </span>
      )}
      {progress.claimedSeats > 0 && (
        <span className="activity-claim">
          {t("collab.progress.claimed", {
            claimed: String(progress.claimedSeats),
            active: String(progress.activeSeats),
          })}
        </span>
      )}
      {queued > 0 && (
        <span className="activity-queued">{t("collab.activity.queued", { count: String(queued) })}</span>
      )}
      {progress.phase !== "settled" && (
        /* 时长只给一处：阶段条右侧。它回答「等了多久」，不代表进度百分比。 */
        <span className="activity-elapsed" aria-hidden="true" title={t("collab.progress.waitedHint")}>
          {formatElapsed(progress.waitedMs)}
        </span>
      )}
    </div>
  );
}

export function ActivityBar({
  agents,
  handoff,
  progress,
  plan = null,
  queued = 0,
  onStop,
  stopping,
  onFocusAgent,
}: {
  /**
   * Host 侧排队条数（follow-up queue）。有它才能回答「我刚发的那几条去哪了」——
   * 派活成功但主 Agent 还在跑时，消息并不会消失，它排在 Host 的队列里。
   */
  queued?: number;
  /** 刚派出去、还没有可见活动的那一段：先给一句「已交给 X」。 */
  handoff?: ActivityHandoff | null;
  /**
   * 派发进度阶段（由 lib/collab/progress.ts 派生）。给了就先画阶段条：
   * 从「已发出、正在唤醒」一路到「N 几个席位接了活」，中间不留纯空白。
   */
  progress?: ProgressStrip | null;
  agents: readonly ActivityAgent[];
  /* 这里没有 now：每位自带 quietMs/elapsedMs，由 pickActiveAgents 按当前时刻算好。
     上一版整条只印一个最长时长，多席位时没人知道那个数字是谁的。 */
  /** 中断这一位；不给就只显示状态。 */
  onStop?: (agentId: string) => void;
  stopping?: boolean;
  onFocusAgent?: (agentId: string) => void;
  /**
   * 这一轮的计划步骤（plan 工具的状态派生）。给了就贴在阶段条右边。
   *
   * 为什么不单独一条：人看「在跑吗」和「做到第几步」是同一个动作，拆成两行后
   * 视线要在输入框上沿来回跳，第二条永远被忽略。
   */
  plan?: PlanStrip | null;
}) {
  const { t } = useI18n();
  /* 有席位在跑就不再喊「已交给」：那句话的使命已经完成，留着只会和真实进度打架。 */
  const pendingHandoff = agents.length === 0 ? handoff ?? null : null;
  /**
   * 收工后阶段条要退场。
   *
   * 原来只要 progress 非 null 就画阶段条，于是这一轮早就答完、没人跑、锚点也被清了，
   * 输入框上沿仍挂着「读板拆解 0s」——一段永远停在起点的进度，看着像还在派、还没开始。
   * phase === "settled" 且没有席位在跑时它没有任何信息量：跑完了就不该再有进度条。
   */
  const strip =
    progress && !(progress.phase === "settled" && agents.length === 0) ? progress : null;
  /**
   * 没有席位在跑时，「读板拆解 / 唤醒中」这两档不是进度，是**上一轮的残影**。
   *
   * 实测截图：这一轮早已答完、五位全 idle、左下角仍挂着「读板拆解 0s」和「0s」。
   * 成因是收工判定要求「主 Agent 派发之后还有过动作」，而短轮次/被停掉的轮次
   * 拿不到任何 after-anchor 信号，phase 就永远停在 reading。这两个阶段的前提
   * 本就是「有人正在干活」：没人跑却还在读板，等于进度条在撒谎。
   * 所以只在确实有席位在跑时画阶段条；空闲时退回「已交给 X」或整条不画。
   */
  const liveStage = strip !== null && (agents.length > 0 || !(strip.phase === "reading" || strip.phase === "waking"));
  /**
   * 计划还在推进时，即使派发阶段已收工（settled）也要保留这一条：
   * 收工那一刻人最想知道的是「几步里做完了几步」，把它藏起来等于最后一屏没有结论。
   * 全收尾（settled === total）且没人跑时它没有信息量 —— 那正是"完事了"，收掉。
   */
  const planLive = plan && plan.total > 0 && (plan.settled < plan.total || agents.length > 0) ? plan : null;
  if (!pendingHandoff && !strip && !planLive && agents.length === 0) return null;

  const anyStalled = agents.some(isStalled);
  /* 只摊开前几位，但人数用全量 —— 折叠不该把「7 个在跑」读成「4 个」。 */
  const shown = agents.slice(0, MAX_ROWS);
  const hidden = agents.length - shown.length;

  if (strip && liveStage && !pendingHandoff) {
    return <ProgressBar progress={strip} queued={queued} plan={planLive} />;
  }
  /* 没有派发阶段条、但有计划在推进：单独把它画出来，不再整条不渲染。 */
  if (!pendingHandoff && agents.length === 0 && planLive) {
    return (
      <div className="activity-progress" data-stale={planLive.stalled ? "true" : "false"} data-phase="plan">
        <span className="activity-plan" data-stalled={planLive.stalled ? "true" : "false"} title={planLive.current ?? undefined}>
          <ol className="activity-plan-dots" aria-hidden="true">
            {Array.from({ length: Math.min(planLive.total, PLAN_DOTS_MAX) }, (_, at) => (
              <li
                key={at}
                className="activity-plan-dot"
                data-state={at < planLive.settled ? "done" : at === planLive.settled ? "current" : "todo"}
              />
            ))}
          </ol>
          <span className="activity-plan-text">
            {t("collab.plan.strip", {
              done: String(Math.min(planLive.settled, planLive.total)),
              total: String(planLive.total),
            })}
          </span>
          {planLive.current ? <span className="activity-plan-now">{planLive.current}</span> : null}
        </span>
      </div>
    );
  }

  if (pendingHandoff) {
    return (
      <div className="activity-bar" data-handoff="true" data-stalled="false">
        <span className="activity-dot" aria-hidden="true" />
        {/* 朗读只播「已交给谁」：等待秒数每秒都在变，整条 aria-live 会把读屏器刷满。 */}
        <span className="activity-count" role="status" aria-live="polite">
          {t("collab.activity.handoff", { name: pendingHandoff.name })}
        </span>
        <span className="activity-task">{pendingHandoff.note}</span>
        {queued > 0 && <span className="activity-queued">{t("collab.activity.queued", { count: String(queued) })}</span>}
        <span className="activity-elapsed" aria-hidden="true" title={t("collab.activity.handoffHint")}>
          {formatElapsed(pendingHandoff.waitedMs)}
        </span>
      </div>
    );
  }

  return (
    <div className="activity-bar" data-stalled={anyStalled ? "true" : "false"}>
      <span className="activity-dot" aria-hidden="true" />
      {/* 朗读区只挂在人数上：时长每秒都在变，整条 live 会把读屏器刷满，而人数变化才是需要通知的事。 */}
      <span className="activity-count" role="status" aria-live="polite">
        {t("collab.activity.running", { count: String(agents.length) })}
      </span>
      <ul className="activity-list">
        {shown.map((agent) => {
          const stalled = isStalled(agent);
          return (
            <li key={agent.id} className="activity-agent" data-stalled={stalled ? "true" : "false"}>
              <button
                type="button"
                className="activity-name"
                onClick={() => onFocusAgent?.(agent.id)}
                title={agent.task}
              >
                {agent.name}
              </button>
              {/* 阶段徽标：颜色 = 事实。空转三分钟和读十个文件长得不一样。 */}
              <span className="activity-stage" data-stage={agent.stage}>
                <i aria-hidden="true" />
                {t(STAGE_KEY[agent.stage], { count: String(agent.waitingChildren) })}
              </span>
              <span className="activity-task" title={agent.action ?? agent.task}>
                {agent.action ?? agent.task}
              </span>
              {/* 红标带的是「多久没动静」——只说 stalled 不给秒数，人没法判断该再等等还是该停。 */}
              {stalled && (
                <span className="activity-flag">
                  {t("collab.activity.stalled")} · {formatElapsed(agent.quietMs)}
                </span>
              )}
              {/* 每位一个时长：整条只给「最长的一个」时，多席位下那个数字到底是谁的没人知道。 */}
              <span className="activity-elapsed" aria-hidden="true" title={t("collab.activity.elapsedHint")}>
                {formatElapsed(agent.elapsedMs)}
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
        {/* 排队归 Host，不归浏览器内存：刷新/多窗口都读同一条队列，所以这里只显示不本地计数。 */}
        {queued > 0 && <li className="activity-more">{t("collab.activity.queued", { count: String(queued) })}</li>}
      </ul>
    </div>
  );
}

export { formatElapsed, STALL_MS };
