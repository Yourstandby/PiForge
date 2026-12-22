/**
 * Event topics pushed by the Agent Host.
 *
 * The host multiplexes every subscription over the same pipe connection.
 * Events are ordered per subscription by a monotonically increasing `seq`.
 */
import type { ManagedProcessView } from "./domains/processes.ts";
import type { TerminalBlock } from "./domains/terminal.ts";
import type { SubagentPoolBudget, SubagentSnapshot } from "./domains/subagents.ts";
import type { HerdrAgentView } from "./domains/herdr.ts";
import type { SessionActivityView, SessionUsageView } from "./domains/session-activity.ts";
import type { AgentEvent } from "./agent-events.generated.ts";

/** Topics that a client can subscribe to for the whole host lifetime. */
export type GlobalTopic = "processes" | "terminal" | "subagents" | "fleet" | "fabric" | "agents";

/** Wire topic emitted for each global subscription topic. */
export const GLOBAL_TOPIC_EVENT = {
  processes: "processes.changed",
  terminal: "terminal.changed",
  subagents: "subagents.changed",
  fleet: "fleet.changed",
  fabric: "fabric.changed",
  agents: "agents.changed",
} as const;

export interface HostEventPayloads {
  "host.shuttingDown": {
    reason: string;
    /** Unix epoch ms after which the host process is gone. */
    deadline: number;
  };
  "processes.changed": {
    processes: ManagedProcessView[];
  };
  "terminal.changed": {
    blocks: TerminalBlock[];
  };
  "subagents.changed": SubagentSnapshot;
  /** 常驻舰队（herdr）实时状态：面板靠它做同步，不再轮询。 */
  "fleet.changed": {
    agents: HerdrAgentView[];
  };
  /**
   * 跨机任务台账变了（派出 / 接收 / 进度 / 终态 / 中断）。
   * 只带一个时间戳：面板收到就去拉一次快照，视图模型仍然只在服务端算一次。
   */
  "fabric.changed": {
    at: number;
  };
  /**
   * 活着的会话集合：Host 在会话 start/stop 时推一次。
   * 面板据此知道"主 Agent 在不在跑"，不用再为每一个圆点轮询。
   */
  "agents.changed": {
    sessions: string[];
    /** 协作场账本快照（按 parentSessionId）：面板画场预算，随主 Agent 活动一起更新。 */
    pools?: Record<string, SubagentPoolBudget>;
    /**
     * 主 Agent 的活动快照（可选）：老 Host 不推这个字段，面板按空处理。
     * 放在同一条主题里而不是新开一条流：活会话集合与它的活动天然同频，
     * 多一条订阅就多一次握手、多一个切栏重连点。
     */
    activity?: SessionActivityView[];
    /**
     * 整场用量（按会话日志算，收尾后冻结）：底部「本会话合计」用它。
     *
     * 和 activity 的分工：activity 是「正在干什么」的内存快照（有界、重启即失），
     * usage 是「这场一共花了多少」的账。分开两个字段而不是并进 activity，
     * 因为前者随推送每秒变、后者在会话收尾后恒定不变。
     */
    usage?: SessionUsageView[];
  };
  "agent.event": {
    sessionId: string;
    /** pi 的原始事件（形状随 pi 变，界面目前读的就是它）。 */
    event: Record<string, unknown>;
    /**
     * 同一事件按 contract/agent-events.schema.json 翻译出来的对外形状。
     * 老 Host 不带这个字段，订阅方按「没有」处理。
     */
    agui?: AgentEvent[];
  };
  "agent.lagged": {
    sessionId: string;
    fromSeq: number;
    reason: "slow_subscriber" | "buffer_overflow";
  };
}

export type HostEventTopic = keyof HostEventPayloads;

/**
 * Maps a subscription topic to the payload its listeners receive, so route
 * adapters never have to repeat the topic-to-event mapping.
 */
export type GlobalEventPayloads = {
  [K in GlobalTopic]: HostEventPayloads[(typeof GLOBAL_TOPIC_EVENT)[K]];
};
