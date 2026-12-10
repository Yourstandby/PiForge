/**
 * 冷启动摘要（session digest）与会话锁 —— 「一个工作区同一时刻只有一个写者」。
 *
 * 内化来源：firstmate 的 bin/fm-session-start.sh 与 sessionstart-nudge 契约，MIT License,
 * Copyright (c) 2026 Kun Chen（见 docs/THIRD-PARTY-NOTICES.md）。搬的是**形状与纪律**：
 * 一次输出全部冷启动信息、缺源标 ABSENT、锁拿不到就只读。
 *
 * 为什么值得做：冷启动最贵的不是读文件，是**重复读**。会话开局往往连读五六个源
 * （计划、黑板、看门狗状态、上一次交付、未决决策），每个都进一次上下文；而读完
 * 它并不会记得"这些已经读过了"。把汇总做成一份 markdown，并在开头明令
 * "不要再逐个读它汇总过的源"，省下的就是那几份重复。
 *
 * 会话锁的判据很硬：**同名工作区同一时刻只有一个写者**。拿不到锁的会话必须只读 ——
 * 它一旦开始派活、合并、改计划，就会和持锁方在同一批文件上互相覆盖。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseStatusLog, reconcileCrewState } from "../lib/collab/crew-status.ts";
import { sessionLockBlock } from "../lib/collab/session-health.ts";
import { readSupervisionBeacon } from "./turnend-guard.ts";

/**
 * 锁文件：相对工作区根。内容一行 `<pid> <epoch ms> [sessionId]`。
 *
 * 第三列是后加的：同一个 Host 进程里可以开多个会话，只比 pid 会让它们互相放行。
 * 老文件只有两列，照样是合法输入 —— 第三列缺失按「锁没记会话」处理，不拒收。
 */
export const SESSION_LOCK_RELATIVE = join(".pi", "session.lock");
/** 摘要落盘位置：与监督心跳同一个目录，冷启动时一次读一份。 */
export const DIGEST_RELATIVE = join(".pi", "supervision", "digest.md");
/** worker 状态行日志的约定位置：摘要自己会去读，不必调用方再传一遍。 */
export const CREW_STATUS_LOG_RELATIVE = join(".pi", "crew.status");

export interface SessionLockInfo {
  pid: number;
  at: number;
  /** 持锁的会话 id；老式两列锁文件没有这一列，读出来是 null。 */
  sessionId: string | null;
}

export function sessionLockPath(cwd: string): string {
  return join(cwd, SESSION_LOCK_RELATIVE);
}

export function digestPath(cwd: string): string {
  return join(cwd, DIGEST_RELATIVE);
}

export function readSessionLock(cwd: string): SessionLockInfo | null {
  try {
    const raw = readFileSync(sessionLockPath(cwd), "utf8").trim();
    const [pidText, atText, sessionText] = raw.split(/\s+/);
    const pid = Number(pidText);
    const at = Number(atText);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    const sessionId = sessionText && sessionText.length > 0 ? sessionText : null;
    return { pid, at: Number.isFinite(at) ? at : 0, sessionId };
  } catch {
    return null;
  }
}

/** 进程还在不在。用 pid 探测（signal 0），不查进程表：跨平台且 O(1)。 */
export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* EPERM = 进程在，只是不是我们的。其余按"不在"处理。 */
    return (error as { code?: string })?.code === "EPERM";
  }
}

export type AcquireResult = { ok: true } | { ok: false; holder: SessionLockInfo; reason: string };

/**
 * 抢会话锁。
 *
 * 持有者已经不在的锁可以直接接管 —— 崩溃留下的锁文件不该把工作区永久锁死；
 * 反过来说，**活着但不认识的进程**（比如另一个 pi 会话）一律拒绝，不做超时抢占：
 * 抢错一次就是两边同时改同一批文件，损失不可回滚。
 */
export function acquireSessionLock(
  cwd: string,
  pid: number,
  now: number = Date.now(),
  sessionId?: string,
): AcquireResult {
  const me = sessionId && sessionId.length > 0 ? sessionId : null;
  const holder = readSessionLock(cwd);
  if (holder && holder.pid !== pid && pidAlive(holder.pid)) {
    return {
      ok: false,
      holder,
      reason: "工作区会话锁被 pid " + holder.pid + " 持有且进程还活着：本会话只读，不要派活或合并",
    };
  }
  /**
   * 同一个 pid 不等于同一个会话：Host 里可以并存多个会话，它们改的是同一批文件。
   * 旧持有者还活着且记着另一个 sessionId 时不能静默覆盖 —— 覆盖等于把对方的写权偷走。
   */
  if (holder && holder.pid === pid && holder.sessionId && me && holder.sessionId !== me && pidAlive(holder.pid)) {
    return { ok: false, holder, reason: "同进程另一个会话持着工作区锁" };
  }
  try {
    const file = sessionLockPath(cwd);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, pid + " " + now + (me ? " " + me : "") + "\n", "utf8");
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      holder: holder ?? { pid: 0, at: 0, sessionId: null },
      reason: "锁文件写不进去：" + (error instanceof Error ? error.message : String(error)),
    };
  }
}

/** 只有持有者能释放：别人的锁不许顺手删。 */
export function releaseSessionLock(cwd: string, pid: number, sessionId?: string | null): boolean {
  const holder = readSessionLock(cwd);
  if (!holder || holder.pid !== pid) return false;
  /**
   * 同 pid 不等于同一个会话。
   *
   * 只比 pid 时，同一个 Host 里的会话 B 收尾会顺手删掉会话 A 的锁 —— A 还在跑，
   * 却已经「没锁」了，之后任何进程都能静默接管。锁上记了 sessionId 就必须比它。
   */
  if (sessionId && holder.sessionId && holder.sessionId !== sessionId) return false;
  try {
    rmSync(sessionLockPath(cwd), { force: true });
    return true;
  } catch {
    return false;
  }
}

export interface PlanTally {
  running: number;
  blocked: number;
  pending: number;
  verified: number;
  total: number;
}

/** 计划计数：只读 nodes[].status，不依赖 project-plan 的严格解析（摘要不该被坏计划拖死）。 */
export function tallyPlan(cwd: string): PlanTally | null {
  const file = join(cwd, ".pi", "project.json");
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const nodes = (raw as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return null;
  const tally: PlanTally = { running: 0, blocked: 0, pending: 0, verified: 0, total: nodes.length };
  for (const node of nodes) {
    const status = (node as { status?: unknown } | null)?.status;
    if (status === "running") tally.running += 1;
    else if (status === "blocked") tally.blocked += 1;
    else if (status === "pending") tally.pending += 1;
    else if (status === "verified") tally.verified += 1;
  }
  return tally;
}

export interface DigestInput {
  cwd: string;
  now: number;
  /** 当前进程 pid；给了就顺带报告锁归属。 */
  pid?: number;
  /**
   * 本会话 id。锁的判据是 (pid, sessionId) 而不是单个 pid —— 同一个 Host 里的第二个
   * 会话也是同一个 pid，只比 pid 会把「别人持锁」读成「锁是我的」。
   */
  sessionId?: string | null;
  /** 未决决策条数（调用方从黑板算，摘要不自己读板）。 */
  openDecisions?: number;
  /** 最近一次监督心跳（epoch ms）。 */
  lastBeatAt?: number | null;
  /** 状态日志原文（可选）：摘要里给一行归并后的当前态。 */
  statusLog?: string | null;
}

export interface SessionDigest {
  markdown: string;
  /** 没能读到的源。空数组 = 全都读到了。 */
  absent: string[];
  /** 只读：工作区锁在别人手里。 */
  readOnly: boolean;
}

/** 状态日志读不到就是 null（文件不存在），而不是空串：两者含义不同。 */
function readStatusLog(cwd: string): string | null {
  try {
    return readFileSync(join(cwd, CREW_STATUS_LOG_RELATIVE), "utf8");
  } catch {
    return null;
  }
}

/** 缺源要显式写出来：空值被当成"没有"跟"读不到"是两回事。 */
function line(label: string, value: string | null): string {
  return "- " + label + "：" + (value === null ? "ABSENT" : value);
}

export function buildSessionDigest(input: DigestInput): SessionDigest {
  const absent: string[] = [];
  const lock = readSessionLock(input.cwd);
  /* 判据只写一份：这里和派活（board-dispatch）、面板（session.health）必须同一口径，
     否则会出现「摘要告诉模型可以写、派活当场拒」这种自相矛盾。 */
  const readOnly =
    input.pid !== undefined &&
    sessionLockBlock(lock, {
      pid: input.pid,
      sessionId: input.sessionId ?? null,
      holderAlive: lock ? pidAlive(lock.pid) : false,
    }) !== null;

  let lockText: string | null = null;
  if (lock) {
    const age = Math.max(0, Math.round((input.now - lock.at) / 1000));
    const alive = pidAlive(lock.pid);
    lockText = "pid " + lock.pid + "（" + age + "s 前，" + (alive ? "进程活着" : "进程已退出，可接管") + "）";
  } else {
    absent.push(".pi/session.lock");
  }

  const tally = tallyPlan(input.cwd);
  let planText: string | null = null;
  if (tally) {
    planText =
      "running " + tally.running + " / blocked " + tally.blocked + " / pending " + tally.pending + " / verified " + tally.verified;
  } else {
    absent.push(".pi/project.json");
  }

  /* 没传就去读心跳文件：让调用方自己读一次，迟早会有人忘，然后误报 ABSENT。 */
  const beat = input.lastBeatAt === undefined ? readSupervisionBeacon(input.cwd) : input.lastBeatAt;
  const beatText = beat === null ? null : Math.max(0, Math.round((input.now - beat) / 1000)) + "s 前";
  if (beat === null) absent.push(".pi/supervision/last-beat");

  /* 没传就去读约定位置：让每个调用方自己传一遍状态日志，迟早有人忘了传。 */
  const statusLog = input.statusLog === undefined ? readStatusLog(input.cwd) : input.statusLog;
  let crewText: string | null = null;
  if (statusLog && statusLog.trim().length > 0) {
    const current = reconcileCrewState(parseStatusLog(statusLog), input.now);
    crewText =
      current.state +
      (current.expired ? "（声明的等待已到期，不再算在等）" : "") +
      (current.text ? "：" + current.text.slice(0, 120) : "");
  }

  const lines = [
    "# PiForge 冷启动摘要",
    "",
    "**读完这一份就够了。** 下面每一项都是汇总，不要再逐个去读它汇总过的源；",
    "只有某个源被标成 ABSENT、或者你怀疑它已经过期时，才去读原始的。",
    "",
    line("会话锁", lockText),
    line("计划", planText),
    line("监督心跳", beatText),
    line("当前 worker 状态", crewText),
    /* 拿不到就不写这一行：写成 ABSENT 会被读成"没有未决决策"，那是另一个意思。 */
    ...(input.openDecisions === undefined ? [] : [line("未决决策", String(input.openDecisions))]),
    line("缺失的源", absent.length === 0 ? "无" : absent.join("、")),
    "",
    readOnly
      ? "**本会话只读**：锁在别的进程手里。不要派活、不要合并、不要改计划 —— 只报告。"
      : "锁可用。继续干活前先确认计划里 running 的那些确实还在跑（心跳新鲜就说明在跑）。",
    "",
  ];

  return { markdown: lines.join("\n"), absent, readOnly };
}

/** 落盘摘要，返回路径。写不进去返回 null —— 摘要不该让调用方失败。 */
export function writeSessionDigest(input: DigestInput): string | null {
  try {
    const digest = buildSessionDigest(input);
    const file = digestPath(input.cwd);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, digest.markdown, "utf8");
    return file;
  } catch {
    return null;
  }
}
