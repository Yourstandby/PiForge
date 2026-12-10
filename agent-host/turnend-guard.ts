/**
 * 收尾守卫（turn-end guard）：带活不许瞎停。
 *
 * 问题：主 Agent 一轮结束就静止，而 loop 计划里可能还有 running 节点 —— 驱动崩了、
 * 会话被中断、或者模型自己觉得「先说一句」就收尾了。这时没人管，活就那么停着，
 * 要等下一句人话才动。firstmate 把它做成了 harness hook（block 或强制一次 bounded
 * follow-up），判据只有两条：**有活** 且 **监督心跳不新鲜**。
 *
 * 搬到 PiForge 有个好处：这里不用为每个 harness 写补丁。心跳由 loop 自己打
 * （`<cwd>/.pi/supervision/last-beat`，每个 tick touch 一次），判断放在 Host 的
 * agent_end 之后 —— loop 活着时心跳新鲜、不打扰；loop 死了但计划里还有活，
 * 心跳过期，于是续一次且只续有限次数。
 *
 * 三条自我约束（少一条就会变成烧钱循环）：
 *   1. 只认 running / blocked 为「活」；pending 只是没开始，不催；
 *   2. 10 分钟内最多续 budget 次，超了就安静 —— 反复续同一件事说明该人看；
 *   3. 纯判定与文件读，不 import 任何会话/模型接口，失败一律吞掉。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { supervisionWakeLedger } from "./wake-classify.ts";

/** 心跳文件：相对工作区根。loop 每个 tick touch 一次。 */
export const BEACON_RELATIVE = join(".pi", "supervision", "last-beat");

/** 缺省宽限：心跳落后这么多才算「监督不新鲜」。 */
export const DEFAULT_GUARD_GRACE_MS = 120_000;
/** 缺省续轮预算：一个窗口内最多续几次。 */
export const DEFAULT_GUARD_BUDGET = 3;
/** 预算窗口。 */
export const GUARD_WINDOW_MS = 10 * 60_000;

export function supervisionBeaconPath(cwd: string): string {
  return join(cwd, BEACON_RELATIVE);
}

/** loop 每 tick 调一次：内容就是时间戳，mtime 不参与判定（复制/同步会改 mtime）。 */
export function touchSupervisionBeacon(cwd: string, now: number = Date.now()): void {
  try {
    const file = supervisionBeaconPath(cwd);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, String(now), "utf8");
  } catch {
    /* 心跳写不进去不该影响 loop 本身。 */
  }
}

export function readSupervisionBeacon(cwd: string): number | null {
  try {
    const raw = readFileSync(supervisionBeaconPath(cwd), "utf8").trim();
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * 计划里还有哪些活没终结。
 *
 * 只读 `.pi/project.json` 的结字段（nodes[].status/taskId），不 import project-plan：
 * 那个模块的解析结果是给 driver 用的严格类型，守卫只想知道「有没有 running」，
 * 多一层依赖反而会把守卫绑死在 loop 的内部结构上。
 */
export function detectLiveWork(cwd: string): string[] {
  const file = join(cwd, ".pi", "project.json");
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return ["loop plan 不可解析（project.json 坏了）"];
  }
  const nodes = (raw as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return [];
  const live: string[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const status = (node as { status?: unknown }).status;
    if (status !== "running" && status !== "blocked") continue;
    const taskId = (node as { taskId?: unknown }).taskId;
    live.push(String(status) + ":" + (typeof taskId === "string" && taskId ? taskId : "?"));
  }
  return live;
}

export interface TurnEndGuardInput {
  now: number;
  /** 最近一次监督心跳（epoch ms）；null = 从未有过。 */
  lastBeatAt: number | null;
  /** 还没终结的活（detectLiveWork 的结果）。空 = 无活，直接放行。 */
  liveWork: readonly string[];
  /** 本窗口内已续轮次数。 */
  followUpsInWindow: number;
  graceMs?: number;
  budget?: number;
}

export type TurnEndGuardAction = "idle" | "follow-up";

export interface TurnEndGuardDecision {
  action: TurnEndGuardAction;
  /** 一句话原因：写日志用，也解释得清「为什么没续 / 为什么续」。 */
  reason: string;
}

/**
 * 判一次收尾：有活 + 心跳不新鲜 + 预算未尽 → 续一轮；其余全部放行。
 *
 * 注意「心跳从未有过」按过期算：那是监督从来没起来过，不是它活着。
 */
export function decideTurnEndGuard(input: TurnEndGuardInput): TurnEndGuardDecision {
  const graceMs = input.graceMs ?? DEFAULT_GUARD_GRACE_MS;
  const budget = input.budget ?? DEFAULT_GUARD_BUDGET;
  if (input.liveWork.length === 0) {
    return { action: "idle", reason: "无未终结的活" };
  }
  if (input.followUpsInWindow >= budget) {
    return {
      action: "idle",
      reason: "10 分钟内已续 " + input.followUpsInWindow + " 次（上限 " + budget + "），交给人看",
    };
  }
  const beatAge = input.lastBeatAt === null ? null : Math.max(0, input.now - input.lastBeatAt);
  if (beatAge !== null && beatAge <= graceMs) {
    return { action: "idle", reason: "监督心跳新鲜（" + Math.round(beatAge / 1000) + "s）" };
  }
  const ageText = beatAge === null ? "从未有心跳" : "心跳已过期 " + Math.round(beatAge / 1000) + "s";
  return {
    action: "follow-up",
    reason: "带活停手：" + input.liveWork.length + " 项未终结（" + input.liveWork.slice(0, 3).join("、") + "），" + ageText,
  };
}

/**
 * 总开关：`PIFORGE_TURNEND_GUARD=0` 关闭。默认开。
 *
 * 为什么要一个开关：这个守卫挂在**每一次** agent_end 上（单 agent 会话也在内）。
 * 判据是"有活 + 心跳过期"，没有 loop 计划的工作区会直接返回 idle，代价只有两次文件读；
 * 但"我只想聊两句，它却自己续了一轮"是那种一旦发生就很难受的体验，
 * 与 PIFORGE_AUTO_RESUME / PIFORGE_WATCHDOG 同一套习惯：能给的一键关掉就给。
 */
export function turnEndGuardEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PIFORGE_TURNEND_GUARD !== "0";
}

/** 每会话的续轮计数；Host 单进程，不需要锁。 */
const followUps = new Map<string, { count: number; windowStart: number }>();

export function resetTurnEndGuardForTest(): void {
  followUps.clear();
  supervisionWakeLedger.reset();
}

function followUpsInWindow(key: string, now: number): number {
  const record = followUps.get(key);
  if (!record) return 0;
  if (now - record.windowStart > GUARD_WINDOW_MS) return 0;
  return record.count;
}

function recordFollowUp(key: string, now: number): void {
  const record = followUps.get(key);
  if (!record || now - record.windowStart > GUARD_WINDOW_MS) {
    followUps.set(key, { count: 1, windowStart: now });
    return;
  }
  record.count += 1;
}

/** 续轮时发出去的那句话：只带定位信息与下一步，不复述计划全文。 */
export function buildTurnEndFollowUp(liveWork: readonly string[]): string {
  const items = liveWork.slice(0, 5).join("、");
  return (
    "收尾守卫：上一轮结束时 loop 计划里还有未终结的活（" + items + "），而监督心跳已经过期。" +
    "先用 loop_status 看一眼进度，再按 loop_next 判断是继续这一轮还是收尾；" +
    "不能推进就把剩下的事写成一条 blocked 结论，不要安静停着。"
  );
}

export interface TurnEndGuardDeps {
  cwd: string;
  /** 真正发出去的那一步由调用方给（Host 用 dispatch 的 follow-up 通道）。 */
  followUp: (message: string) => Promise<unknown>;
  /** 会话键，用来记预算；缺省用 cwd。 */
  sessionKey?: string;
  /**
   * 调用方才知道的额外活（典型：Host 内存里还在跑的子 agent）。
   *
   * 为什么必须由调用方给：子 agent 是进程内状态，没有文件可读。而"派出三个子 agent
   * 却没写 loop 计划"正是最常见的带活停手 —— 只看 .pi/project.json 会把它漏掉。
   */
  extraLiveWork?: readonly string[];
  now?: number;
  graceMs?: number;
  budget?: number;
}

/**
 * 一次完整的收尾守卫（含 IO）。
 *
 * 失败一律吞：守卫是补漏，不是出话的前置条件 —— 它自己报错不能影响会话收尾。
 */
export async function maybeGuardTurnEnd(deps: TurnEndGuardDeps): Promise<TurnEndGuardDecision> {
  if (!turnEndGuardEnabled()) return { action: "idle", reason: "收尾守卫已关闭（PIFORGE_TURNEND_GUARD=0）" };
  const now = deps.now ?? Date.now();
  const key = deps.sessionKey ?? deps.cwd;
  try {
    const liveWork = [...detectLiveWork(deps.cwd), ...(deps.extraLiveWork ?? [])];
    const decision = decideTurnEndGuard({
      now,
      lastBeatAt: readSupervisionBeacon(deps.cwd),
      liveWork,
      followUpsInWindow: followUpsInWindow(key, now),
      graceMs: deps.graceMs,
      budget: deps.budget,
    });
    if (decision.action !== "follow-up") return decision;
    recordFollowUp(key, now);
    await deps.followUp(buildTurnEndFollowUp(liveWork));
    return decision;
  } catch (error) {
    return { action: "idle", reason: "守卫自身失败（已忽略）：" + (error instanceof Error ? error.message : String(error)) };
  }
}
