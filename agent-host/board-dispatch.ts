/**
 * 黑板派活 → 真子 Agent 的 Host 侧兜底。
 *
 * 为什么放在 Host 而不是面板：面板那套「见到 assign 就 spawn」只在面板开着时才跑，
 * 而且要求模型自觉写 `assign`/`@seat`。模型换个说法、面板关掉，活就只停在黑板上，
 * Task Flow 永远只有四张空席位。这里在写板的唯一出口做一次判定：
 *   结构化 assign 优先 → 退到 `assign:<seat>` ref / `@seat` 开头 → 都不认就什么都不做。
 *
 * 幂等键是 (黑板 seq, 席位)：重连、重放、界面重挂载都不会把同一个席位拉起两次。
 * 同名子 Agent 已经在跑也直接跳过 —— 人和模型可能同时派同一个活。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import { parseSeatAssignment } from "../lib/collab/assign.ts";
import { findSeat, seatBriefing } from "../lib/collab/team.ts";
import { getCollabBoard } from "./collab-board.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { listSubagents, spawnSubagent, type SpawnSubagentInput } from "./subagents.ts";

const spawned = new Map<string, Set<string>>();

export interface DispatchTarget {
  seat: string;
  name: string;
  /** 已经拼好席位任务书的正文（不是黑板原文）。 */
  task: string;
}

/**
 * 从一条黑板记录里读出「该派谁」。拿不准就返回空 —— 认错一条会凭空拉起一个
 * 子 Agent（真的烧 token、真的改文件），比漏掉十条吵得多。
 */
export function planSeatDispatch(entry: BoardEntry): DispatchTarget[] {
  /**
   * 人从面板写的是 note（输入框的类型按钮里没有 task），派活信号是内容：
   * `@Coder …` 开头或带 `assign:<seat>` ref。所以这里只挡掉明确不是派活的类型，
   * 不能写死 task —— 写死之后"人派活"这条路永远不触发。
   * question/answer 也收：人用问句派活（"这块谁来收？@qa"）很常见，
   * 而认不认得出派活本来就不看类型、只看 assign/mention。
   */
  if (entry.kind === "artifact" || entry.kind === "claim" || entry.kind === "grant") return [];
  const rows: DispatchTarget[] = [];
  const seen = new Set<string>();
  for (const item of entry.assign ?? []) {
    const seat = findSeat(item.seat);
    if (!seat || seen.has(seat.id)) continue;
    const task = item.task.trim();
    if (!task) continue;
    seen.add(seat.id);
    rows.push({ seat: seat.id, name: seat.name, task: seatBriefing(seat, task) });
  }
  if (rows.length > 0) return rows;

  const single = parseSeatAssignment(entry);
  if (!single) return [];
  const seat = findSeat(single.seatId);
  const task = single.text.trim();
  if (!seat || !task) return [];
  return [{ seat: seat.id, name: seat.name, task: seatBriefing(seat, task) }];
}

export interface BoardDispatchInput {
  sessionId: string;
  entry: BoardEntry;
  cwd: string | null;
  /** 测试注入；缺省走真实 spawnSubagent。 */
  spawn?: (input: SpawnSubagentInput) => Promise<unknown>;
}

function noteFailure(sessionId: string, target: DispatchTarget, reason: string): void {
  try {
    getCollabBoard(getAgentDir(), sessionId).post({
      author: { id: "agent:" + sessionId, name: "主 Agent", role: "parent" },
      kind: "note",
      text: target.name + " 自动派活失败：" + reason,
      summary: "自动派活失败 · " + target.name,
    });
  } catch {
    /* 写板失败不影响派发结果 */
  }
}

/**
 * 派活并拉起子 Agent。返回真正拉起的席位名；不抛错（调用方是写板的热路径）。
 */
export async function dispatchSeatAgents(input: BoardDispatchInput): Promise<string[]> {
  const targets = planSeatDispatch(input.entry);
  if (targets.length === 0) return [];
  if (!input.cwd) {
    for (const target of targets) noteFailure(input.sessionId, target, "不知道会话的工作目录");
    return [];
  }

  const done = spawned.get(input.sessionId) ?? new Set<string>();
  spawned.set(input.sessionId, done);
  const running = new Set(
    listSubagents()
      .filter((agent) => agent.parentSessionId === input.sessionId && agent.status === "running")
      .map((agent) => agent.name),
  );

  const started: string[] = [];
  for (const target of targets) {
    const key = input.entry.seq + ":" + target.seat;
    if (done.has(key) || running.has(target.name)) continue;
    done.add(key);
    try {
      const spawn = input.spawn ?? spawnSubagent;
      await spawn({
        name: target.name,
        task: target.task,
        cwd: input.cwd,
        parentSessionId: input.sessionId,
      });
      started.push(target.name);
    } catch (error) {
      /* 失败允许重试：同一 seq 下次还能派，否则一次网络抖动就永久丢活。 */
      done.delete(key);
      noteFailure(input.sessionId, target, error instanceof Error ? error.message : String(error));
    }
  }
  return started;
}

export function resetBoardDispatchForTest(): void {
  spawned.clear();
}
