/**
 * 协作面板的「工作区健康」—— 会话锁、只读态、监督心跳、收尾守卫开关、worker 状态行。
 *
 * 为什么统一收在一处：这五样东西分别住在锁文件、心跳文件、环境变量和状态行日志里，
 * 前端要判断的却是同一个问题 —— **这个会话现在能不能动手**。分成五条路由去问，
 * 就会出现「锁说只读、心跳说在跑、按钮还是亮的」这种自相矛盾的界面。
 *
 * 判据必须是 Host 的 pid，不是 Next 进程的：正常状态下锁就握在 Host 手里，
 * 拿渲染进程的 pid 去比会天天误报"只读"。所以这里既给纯函数（Host 侧装配，可单测），
 * 也给一个只读盘的 collect，HTTP 层只负责转发。
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseStatusLog, reconcileCrewState, type CrewCurrentState } from "./crew-status.ts";
import { formatAge } from "./format-age.ts";
import { BEACON_RELATIVE, PLAN_RELATIVE, SESSION_LOCK_RELATIVE } from "./health-sources.ts";

/* 路径原样来自 health-sources：采集器、说明卡、能力面板必须认同一份字符串，
   否则「表里有、采集器不产出」这种死分支会一直存在（.pi/session.lock 就是这样）。 */
export { BEACON_RELATIVE, PLAN_RELATIVE, SESSION_LOCK_RELATIVE };

/** worker 状态行日志：聚合一份。 */
export const CREW_LOG_RELATIVE = join(".pi", "crew.status");
/** worker 状态行日志：每个 worker 一份（文件名 = worker id）。 */
export const CREW_DIR_RELATIVE = join(".pi", "crew");

export interface LockHolder {
  pid: number;
  at: number;
  /** 持锁会话；老式两列锁没有这一列。 */
  sessionId?: string | null;
}

export interface SessionHealth {
  readOnly: boolean;
  /** 锁在谁手里。没锁就是 null（正常态之一：还没开会话）。 */
  holder: LockHolder | null;
  /** 持有者还活着吗。崩溃留下的锁不算只读（可以接管）。 */
  holderAlive: boolean;
  /**
   * 该在却没有 / 存在但读不出来 / 已经过期 —— 这些才亮顶栏药丸，形如 .pi/supervision/last-beat。
   *
   * 判据是「异常」，不是「文件不存在」：缺失的一律先问 health-sources 的 missingLevel，
   * 只有 issue 档才进来。旧字段名 absent 把这两件事混成一个，于是新工作区永远亮着「缺源」。
   */
  issues: string[];
  /** 还没启用的能力（没开过 loop / 还没派过活）。只进能力面板，永不亮药丸。 */
  idle: string[];
  heartbeatAt: number | null;
  heartbeatAgeMs: number | null;
  /** 收尾守卫总开关（PIFORGE_TURNEND_GUARD=0 关）。 */
  guardEnabled: boolean;
  /** worker id → 当前态。空对象 = 没有任何状态行（不是「都在闲」）。 */
  crew: Record<string, CrewCurrentState>;
}

export interface SessionHealthInput {
  pid: number;
  /** 当前会话 id。缺失时退回旧判据（同 pid 即放行），否则老前端会立刻误报只读。 */
  sessionId?: string | null;
  now: number;
  lock: LockHolder | null;
  holderAlive: boolean;
  issues: string[];
  idle: string[];
  heartbeatAt: number | null;
  guardEnabled: boolean;
  crew: Record<string, CrewCurrentState>;
}

/**
 * 装配。
 *
 * 只读的判据只有一条：**锁被另一个活着的进程拿着**。别人的死锁可以直接接管，
 * 所以不算只读 —— 否则一次崩溃会让工作区永久只读，比误写还糟。
 */
export function buildSessionHealth(input: SessionHealthInput): SessionHealth {
  const lock = input.lock;
  const readOnly =
    sessionLockBlock(lock, {
      pid: input.pid,
      sessionId: input.sessionId ?? null,
      holderAlive: input.holderAlive,
    }) !== null;
  return {
    readOnly,
    holder: lock,
    holderAlive: input.holderAlive,
    issues: input.issues,
    idle: input.idle,
    heartbeatAt: input.heartbeatAt,
    heartbeatAgeMs: input.heartbeatAt === null ? null : Math.max(0, input.now - input.heartbeatAt),
    guardEnabled: input.guardEnabled,
    crew: input.crew,
  };
}

export { formatAge };

/** 横幅主句：一句话说清「为什么我不能派活」。 */
export function describeReadOnly(health: SessionHealth, now: number = Date.now()): string {
  if (!health.readOnly || !health.holder) return "";
  return "工作区锁在 pid " + health.holder.pid + "（" + formatAge(now - health.holder.at) + "）手里";
}

/** 心跳行：设置面板那一行。null 不是 0 —— 没心跳要说「没有」，不能说「0 秒前」。 */
export function describeHeartbeat(health: SessionHealth): string {
  if (!health.guardEnabled) return "监督心跳：已关闭（PIFORGE_TURNEND_GUARD=0）";
  if (health.heartbeatAgeMs === null) return "监督心跳：没有心跳文件（loop 没跑过）";
  return "监督心跳：" + formatAge(health.heartbeatAgeMs);
}

/** pid 还在不在。signal 0 只探测不打扰，跨平台且 O(1)。 */
export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* EPERM = 进程在，只是不是我们的。 */
    return (error as { code?: string })?.code === "EPERM";
  }
}

export function readLock(cwd: string): LockHolder | null {
  try {
    const parts = readFileSync(join(cwd, SESSION_LOCK_RELATIVE), "utf8").trim().split(/\s+/);
    const pid = Number(parts[0]);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    const at = Number(parts[1]);
    const sessionId = parts[2] && parts[2].length > 0 ? parts[2] : null;
    return { pid, at: Number.isFinite(at) ? at : 0, sessionId };
  } catch {
    return null;
  }
}

/**
 * 唯一的放行判据：「这个会话现在能不能写这个工作区」。null = 放行，非 null = 拦截理由。
 *
 * 为什么只写这一份：派活（board-dispatch）和面板（buildSessionHealth）原本各写一套
 * pid 比较，加 sessionId 时只要有一处漏改，就会变成「面板说只读、派活照派」。
 *
 * 四种放行：没有锁、同 pid 且锁没记会话（老文件）、同 pid 且会话相同、持有进程已死。
 * sessionId 缺失时保持旧的「同 pid 放行」—— 老前端不带这个参数，一改就全军误报只读。
 */
export function sessionLockBlock(
  lock: LockHolder | null,
  input: { pid: number; sessionId?: string | null; holderAlive: boolean },
): string | null {
  if (!lock) return null;
  if (!input.holderAlive) return null;
  const mine = input.sessionId && input.sessionId.length > 0 ? input.sessionId : null;
  const held = lock.sessionId && lock.sessionId.length > 0 ? lock.sessionId : null;
  if (lock.pid === input.pid) {
    if (!held || !mine || held === mine) return null;
    return "工作区锁在同一个 Host pid " + lock.pid + " 的另一个会话（" + held + "）手里：本会话只读";
  }
  return "工作区锁在 pid " + lock.pid + " 手里：本会话只读";
}

export function readBeaconAt(cwd: string): number | null {
  try {
    const value = Number(readFileSync(join(cwd, BEACON_RELATIVE), "utf8").trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** 收尾守卫开关。与 turnend-guard 同一判据：只有 "0" 是关。 */
export function guardEnabledOf(env: Record<string, string | undefined> = process.env): boolean {
  return env.PIFORGE_TURNEND_GUARD !== "0";
}

/**
 * worker 状态行：优先读 .pi/crew/<id>.status（一人一份），再补一份聚合
 * .pi/crew.status（键为 *）。两种写法都有人用，读不全就等于没读。
 */
export function readCrewStates(cwd: string, now: number): Record<string, CrewCurrentState> {
  const states: Record<string, CrewCurrentState> = {};
  try {
    const dir = join(cwd, CREW_DIR_RELATIVE);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".status")) continue;
      const id = basename(name, ".status");
      const events = parseStatusLog(readFileSync(join(dir, name), "utf8"));
      states[id] = reconcileCrewState(events, now);
    }
  } catch {
    /* 没有这个目录是常态：绝大多数工作区还没写过状态行。 */
  }
  try {
    const events = parseStatusLog(readFileSync(join(cwd, CREW_LOG_RELATIVE), "utf8"));
    if (events.length > 0) states["*"] = reconcileCrewState(events, now);
  } catch {
    /* 同上。 */
  }
  return states;
}

/**
 * loop 计划的三态。
 *
 * 不能只看 existsSync：一个写了一半的 project.json 会让「自动跑整个项目」在 loop 里当场失败，
 * 而面板那时还显示一切正常 —— 这正是要报出来的一种真异常。
 */
export type PlanState = "ok" | "missing" | "broken";

/** 心跳停多久算「监督已经没了」。loop 每 12 秒 touch 一次，10 分钟足够跨过一整轮派活。 */
export const BEACON_STALE_MS = 10 * 60_000;

export function readPlanState(cwd: string): PlanState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(cwd, PLAN_RELATIVE), "utf8"));
    return parsed && typeof parsed === "object" ? "ok" : "broken";
  } catch (error) {
    /* ENOENT = 还没开过 loop，是常态；解析失败 / 读不动才是 broken。 */
    return (error as { code?: string })?.code === "ENOENT" ? "missing" : "broken";
  }
}

/** Host 侧的取数入口：一次读全，装配交给纯函数。 */
export function collectSessionHealth(input: {
  cwd: string;
  pid: number;
  /** 调用方会话 id（可选）。不传就退回旧的「同 pid 放行」。 */
  sessionId?: string | null;
  now?: number;
  env?: Record<string, string | undefined>;
}): SessionHealth {
  const now = input.now ?? Date.now();
  const env = input.env ?? process.env;
  const lock = readLock(input.cwd);

  /* 两个数组分的是「严重度」，不是「文件名」：idle 是还没启用的能力，issues 是真异常。 */
  const issues: string[] = [];
  const idle: string[] = [];

  const plan = readPlanState(input.cwd);
  if (plan === "missing") idle.push(PLAN_RELATIVE);
  else if (plan === "broken") issues.push(PLAN_RELATIVE);

  /* 心跳三态：没有文件 = 还没派过活（常态）；读不出时间 = 文件坏了；有但过期 = 监督停了。
     过期只在「有计划 + 守卫开着」时才算异常：关掉守卫本来就不该有心跳。 */
  const guardEnabled = guardEnabledOf(env);
  const heartbeatAt = readBeaconAt(input.cwd);
  const beatPresent = existsSync(join(input.cwd, BEACON_RELATIVE));
  if (!beatPresent) idle.push(BEACON_RELATIVE);
  else if (heartbeatAt === null) issues.push(BEACON_RELATIVE);
  else if (guardEnabled && plan === "ok" && now - heartbeatAt > BEACON_STALE_MS) issues.push(BEACON_RELATIVE);

  return buildSessionHealth({
    pid: input.pid,
    sessionId: input.sessionId ?? null,
    now,
    lock,
    holderAlive: lock ? pidAlive(lock.pid) : false,
    issues,
    idle,
    heartbeatAt,
    guardEnabled,
    crew: readCrewStates(input.cwd, now),
  });
}
