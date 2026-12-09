/**
 * 模式是泳道，不是开关。
 *
 * 为什么不能「改一下工具集就切模式」：工具集是会话属性，SDK 没有运行时改
 * allowlist 的入口（agent-session 里只有一个私有的 _allowedTools），所以切模式
 * 必然要么重建会话（冷启动几百 MB），要么换一条泳道。
 *
 * 这里只做两件事：维护「这个会话现在在哪条泳道」、给出切换闸门。
 * 真正的 fork 由 rpc-manager 的 case fork 承担（createBranchedSession 已在用），
 * 所以状态机必须能被单测锁住 —— 闸门写错会让两条泳道同时改同一批文件。
 */
export const LANE_MODES = ["collab", "solo"] as const;
export type LaneMode = (typeof LANE_MODES)[number];

export interface LaneState {
  mode: LaneMode;
  /** solo 泳道的 fork id；collab 时恒为 null（主线就是泳道本身）。 */
  laneId: string | null;
  /** 最近一次切换的时刻。 */
  at: number;
}

export const SWITCH_REJECT_REASONS = ["busy", "dirty"] as const;
export type SwitchRejectReason = (typeof SWITCH_REJECT_REASONS)[number];

export interface SwitchInput {
  sessionId: string;
  to: LaneMode;
  /** 主线是否在跑：fork 读的是流式 .jsonl，跑的时候会读到半个文件。 */
  running: boolean;
  /** 工作区里未提交的改动（git status --porcelain 的文件名）。 */
  dirty: readonly string[];
  /** 允许带脏切换（人已经显式 stash 过）。 */
  allowDirty?: boolean;
  now?: number;
}

export interface SwitchResult {
  ok: boolean;
  /** 成功时是切换后的状态；失败时是当前状态（保持不变）。 */
  state: LaneState;
  reason?: SwitchRejectReason;
  /** 失败时要人处理的东西：busy 时为空，dirty 时是文件清单。 */
  blockedBy?: string[];
}

const lanes = new Map<string, LaneState>();

export function laneFor(sessionId: string): LaneState {
  const existing = lanes.get(sessionId);
  if (existing) return existing;
  /**
   * 默认必须是 solo（= 单 Agent，不裁工具）。
   *
   * 反过来默认协作会让每一个普通聊天会话都失去 edit/write/bash —— 裁工具的接线
   * 一旦生效，普通会话就被当成 Director 处理，这是不可接受的默认值。
   * 协作要人显式打开（见 switchLane）。
   */
  const initial: LaneState = { mode: "solo", laneId: null, at: 0 };
  lanes.set(sessionId, initial);
  return initial;
}

/**
 * 黑板上的模式痕迹：每轮写一条，历史里就能看出「这段是谁干的」。
 * 用 ref 而不是正文，是因为正文会被模型改写，ref 不会。
 */
export function modeRef(mode: LaneMode): string {
  return "mode:" + mode;
}

/**
 * 切换闸门。两条硬条件，缺一不可：
 *   1. 主线不在跑（流式期间 fork 会拿到半截上下文）—— **只拦进协作方向**，
 *      理由见下面 running 那段；
 *   2. 工作区干净，或人已显式 stash（否则两条泳道的改动搅在一起，
 *      事后没人能说清哪个 commit 属于哪一轮）。
 *
 * 这里**不**做 stash：Host 替人提交或暂存别人的改动是越权，这个 checkout
 * 常常同时有别的会话在改。闸门只负责拦，处理交给人。
 */
export function switchLane(input: SwitchInput): SwitchResult {
  const current = laneFor(input.sessionId);
  if (current.mode === input.to) return { ok: true, state: current };

  /**
   * busy 只拦「进协作」。
   *
   * 切回 solo 不 fork 任何东西（这里只改状态；真正的 fork 在 createBranchedSession
   * 与 collab_solo_finish 里），而它本身就是「把写工具还回来」的一步降级。卡在这里
   * 的后果是：主 Agent 一在跑，人永远退不出协作泳道 —— 界面已经回到单 Agent，工具集
   * 却还裁着，正是最该避免的静默错位。
   */
  if (input.running && input.to === "collab") {
    return { ok: false, state: current, reason: "busy" };
  }
  if (!input.allowDirty && input.dirty.length > 0) {
    return { ok: false, state: current, reason: "dirty", blockedBy: [...input.dirty] };
  }

  const next: LaneState = {
    mode: input.to,
    laneId: input.to === "solo" ? "solo:" + input.sessionId + ":" + (input.now ?? Date.now()) : null,
    at: input.now ?? Date.now(),
  };
  lanes.set(input.sessionId, next);
  return { ok: true, state: next };
}

/** solo 泳道收尾：回主线。回灌内容由 solo-handoff 生成，这里只管状态。 */
export function closeSoloLane(sessionId: string, now = Date.now()): LaneState {
  const next: LaneState = { mode: "collab", laneId: null, at: now };
  lanes.set(sessionId, next);
  return next;
}

/**
 * 从持久化状态恢复（Host 重启后第一次用到这个会话）。
 * 只在内存里还没有结论时写入，避免把一次切换回退掉。
 */
export function primeLane(sessionId: string, mode: LaneMode, now = Date.now()): LaneState {
  const current = laneFor(sessionId);
  if (current.at !== 0) return current;
  const restored: LaneState = { mode, laneId: mode === "solo" ? "solo:" + sessionId + ":" + now : null, at: now };
  lanes.set(sessionId, restored);
  return restored;
}

export function resetLanesForTest(): void {
  lanes.clear();
}
