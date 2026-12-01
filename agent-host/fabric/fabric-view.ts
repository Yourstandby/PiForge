/**
 * 机器面板的视图模型：把 snapshot 变成「一行一台机器 + 一个任务列表」。
 *
 * 单独放一层是因为 UI 只管画：在线判定、档位措辞、时间格式、超时标记都在这里定死，
 * 面板组件里不再出现业务判断（那些判断一旦漂移，同一台机器会在两处显示不同状态）。
 */
import {
  FABRIC_DEADLINE_MS,
  FABRIC_GRANTS,
  type FabricGrant,
  type FabricPeer,
} from "../../contract/domains/fabric.ts";
import { isTerminalState, type TaskRecord } from "./dispatch.ts";
import type { PeerLoad } from "./dispatcher.ts";

/** 心跳超过这个年龄就显示「离线」：与选机规则 PEER_ONLINE_HB_MS 保持一致。 */
export const PEER_STALE_MS = 5_000;

/**
 * 负载快照本身的有效期。
 *
 * 宿主每 2 秒探测一次，正常远小于这个数；超过就当快照已经停了（宿主卡住 / 休眠），
 * 一律显示离线——宁可少显示一台在线，也别把一个小时前的 online 当真。
 */
export const PEER_LOAD_STALE_MS = 15_000;

export interface FabricPeerRowView {
  nodeId: string;
  /** 显示用短 id：前 6 位，够区分又不会把面板撑破。 */
  shortId: string;
  name: string;
  address: string;
  port: number;
  endpoint: string;
  grants: FabricGrant;
  /** 档位的人话说法（面板直接展示，不需要 UI 再翻译）。 */
  grantsLabel: string;
  labels: string[];
  appVersion: string;
  online: boolean;
  queueDepth: number | null;
  /** 上次见到它的相对时间，例如 "3 分钟前"；从未见过是 "—"。 */
  lastSeen: string;
}

export interface FabricTaskRowView {
  taskId: string;
  peerId: string;
  shortPeerId: string;
  state: TaskRecord["state"];
  stateLabel: string;
  deadlineClass: TaskRecord["deadlineClass"];
  deadlineLabel: string;
  /** 剩余时间（ms）；已终态为 null。 */
  remainingMs: number | null;
  /** 已经超过 deadline 但还没对账：面板要显示「等对账」而不是「失败」。 */
  overdue: boolean;
  summary: string;
  /** running 期间的最近进度（终态后保留最后一次）。 */
  progress: string;
  /** 结构化代码与参数：面板按自己的语言渲染。 */
  progressCode: string;
  progressParams: Record<string, string | number> | null;
  progressLabel: string;
  files: string[];
  updatedAt: number;
  updatedLabel: string;
}

const GRANT_LABELS: Record<FabricGrant, string> = {
  "read-only": "只读",
  "workspace-rw": "可读写工作区",
  "workspace-rw+bash": "可读写 + 执行命令",
};

const STATE_LABELS: Record<TaskRecord["state"], string> = {
  submitted: "已投递",
  accepted: "对方已接收",
  running: "执行中",
  done: "已完成",
  failed: "失败",
  lost: "失联（等对账）",
  cancelled: "已取消",
};

const DEADLINE_LABELS: Record<TaskRecord["deadlineClass"], string> = {
  quick: "短任务",
  build: "构建类",
  long: "长任务",
};

export function formatRelative(then: number | null, now: number): string {
  if (then === null) return "—";
  const delta = now - then;
  if (delta < 0) return "刚刚";
  if (delta < 60_000) return `${Math.max(1, Math.round(delta / 1000))} 秒前`;
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} 小时前`;
  return `${Math.round(delta / 86_400_000)} 天前`;
}

export function sanitizeGrantForView(raw: unknown): FabricGrant {
  return typeof raw === "string" && (FABRIC_GRANTS as readonly string[]).includes(raw)
    ? (raw as FabricGrant)
    : "read-only";
}

export function buildPeerRows(
  peers: readonly FabricPeer[],
  loads: readonly PeerLoad[],
  now = Date.now(),
): FabricPeerRowView[] {
  const byId = new Map(loads.map((load) => [load.nodeId, load]));
  return peers
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((peer) => {
      const load = byId.get(peer.nodeId);
      // at 是“什么时候测的”（探测侧打的戳），没带戳的老快照按当前时刻算，行为不变。
      const measuredAt = typeof load?.at === "number" ? load.at : now;
      const fresh =
        load?.online === true &&
        load.hbAgeMs !== null &&
        load.hbAgeMs <= PEER_STALE_MS &&
        now - measuredAt <= PEER_LOAD_STALE_MS;
      const grants = sanitizeGrantForView(peer.grants);
      return {
        nodeId: peer.nodeId,
        shortId: peer.nodeId.slice(0, 6),
        name: peer.name,
        address: peer.address,
        port: peer.port,
        endpoint: `${peer.address}:${peer.port}`,
        grants,
        grantsLabel: GRANT_LABELS[grants],
        labels: [...(load?.labels ?? [])],
        appVersion: peer.appVersion,
        online: fresh,
        queueDepth: load?.queueDepth ?? null,
        lastSeen: formatRelative(peer.lastSeenAt, now),
      };
    });
}

export function buildTaskRows(tasks: readonly TaskRecord[], now = Date.now()): FabricTaskRowView[] {
  return tasks
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((task) => {
      const terminal = isTerminalState(task.state);
      const remainingMs = terminal ? null : Math.max(0, task.deadlineAt - now);
      return {
        taskId: task.taskId,
        peerId: task.peerId,
        shortPeerId: task.peerId.slice(0, 6),
        state: task.state,
        stateLabel: STATE_LABELS[task.state] ?? task.state,
        deadlineClass: task.deadlineClass,
        deadlineLabel: DEADLINE_LABELS[task.deadlineClass] ?? task.deadlineClass,
        remainingMs,
        overdue: !terminal && now > task.deadlineAt,
        summary: task.summary,
        progress: task.progress,
        progressCode: task.progressCode,
        progressParams: task.progressParams,
        progressLabel:
          task.progress && !terminal && task.progressAt !== null
            ? `${task.progress} · ${formatRelative(task.progressAt, now)}`
            : task.progress,
        files: [...task.files],
        updatedAt: task.updatedAt,
        updatedLabel: formatRelative(task.updatedAt, now),
      };
    });
}

/** 面板顶部的汇总：在线几台、跑着几个、失败的要不要人管。 */
export function summarize(
  peerRows: readonly FabricPeerRowView[],
  taskRows: readonly FabricTaskRowView[],
): { online: number; peers: number; running: number; needsAttention: number } {
  return {
    peers: peerRows.length,
    online: peerRows.filter((row) => row.online).length,
    running: taskRows.filter((row) => row.state === "running" || row.state === "accepted").length,
    needsAttention: taskRows.filter((row) => row.state === "failed" || row.overdue).length,
  };
}

export function deadlineSummary(): { className: TaskRecord["deadlineClass"]; ms: number }[] {
  return (Object.keys(FABRIC_DEADLINE_MS) as TaskRecord["deadlineClass"][]).map((className) => ({
    className,
    ms: FABRIC_DEADLINE_MS[className],
  }));
}
