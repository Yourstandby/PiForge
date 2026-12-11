/**
 * 无人值守值守员（Host 侧）：没人开面板时，派活仍然会被拉起。
 *
 * 为什么需要它：拉起席位的判定原来只有一处 —— CollabSurface 里的 effect
 * （每轮扫黑板 → pendingSeatSpawns → spawnRecruit）。面板一关，黑板还在、
 * 派活还在，但**没有任何进程在读**：人下班前写下的「@coder 收尾」会一直躺在板上，
 * 直到第二天有人打开面板才被拉起。人值守时这不是问题，无人值守时它就是这个功能的意义所在。
 *
 * 三条纪律：
 *   1. **只补人写的**：author.role 必须不是宿主派工角色（`hostDispatchesIt`）。
 *      模型侧写板在 board 工具那一刻 Host 已经派过了（agent-host/board-dispatch.ts），
 *      这里再派一手就是两份会话抢同一批文件。
 *   2. **账本在 Host 自己身上**：面板用 useRef 挡重入，Host 没有 ref，所以进度落盘成
 *      `<stateDir>/watch/ledger.json` —— 重启后仍然记得「第三行已经派过」，
 *      不会因为 Host 重启把整块黑板重放一遍。
 *   3. **失败要留痕且只留一次**：文案与幂等键沿用 lib/collab/seat-spawn.ts 的
 *      `seatFailText` / `DISPATCH_FAILED_REF`，面板与值守员看到的是同一条事实。
 *
 * 默认关闭（`PIFORGE_COLLAB_WATCH=1` 才开）：面板与值守员同时跑时，谁先扫到谁拉起，
 * 另一个人记进账本 —— 这是安全的，只是没必要；想让 Host 兜住无人值守就必须开着。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BoardEntry } from "../contract/domains/board.ts";
import {
  DISPATCH_FAILED_REF,
  alreadyTried,
  hostDispatchesIt,
  pendingSeatSpawns,
  seatFailText,
  type SeatSpawn,
} from "../lib/collab/seat-spawn.ts";
import { findSeat, seatBriefing } from "../lib/collab/team.ts";
import { parseSeatAssignment } from "../lib/collab/assign.ts";
import type { CollabBoard } from "./collab-board.ts";

/** 账本里的一条：某条派活（席位 + seq）已经处理过。 */
export interface WatchClaim {
  seatId: string;
  seq: number;
  at: number;
  /** `done` 派成功；`failed` 已写失败记录；`skipped` 席位已在场（正常接替）。 */
  outcome: "done" | "failed" | "skipped";
}

export interface WatchLedger {
  /** sessionId → 已处理的派活。 */
  sessions: Record<string, WatchClaim[]>;
}

export interface WatchSpawner {
  /** 与面板 `spawnRecruit` 同形：name 是席位名，task 是任务书正文。 */
  spawn(input: { name: string; task: string }): Promise<{ ok: boolean; text: string; error?: string }>;
  /** 这个席位现在是否已经在场（在场就只是接替，不必再拉起一份）。 */
  seated?(seatName: string): boolean | Promise<boolean>;
}

/**
 * 研判层（可选）：把「只说了目标、没点名」的记录判断成一条派工。
 *
 * 为什么挂在值守员里：两条链路要串起来 —— 研判的结果**就是**一条 `assign:<seat>`
 * 记录，写回黑板之后由下一轮（或面板）按常规路径拉起席位。这样只有"判断"是新代码，
 * 拉起、幂等、失败留痕全部复用已有那套。
 */
export interface WatchRouter {
  /** 这一轮要研判的目标（缺省由 Host 侧的 pendingGoals 给出）。 */
  goals(board: readonly BoardEntry[]): Array<{ seq: number; text: string }>;
  /** 研判一条；返回 null 表示不派。 */
  route(goal: { seq: number; text: string }): Promise<{ seatId: string; text: string } | null>;
  /** 研判过（不论结论）之后要留下的 ref，挡下一轮重复调模型。 */
  assessedRef: string;
}

export interface WatchDeps {
  /** 状态目录：账本落 `<stateDir>/ledger.json`。 */
  stateDir: string;
  spawn: WatchSpawner["spawn"];
  seated?: WatchSpawner["seated"];
  /** 取黑板：由调用方注入（这里不猜 agentDir，测试也不用造目录树）。 */
  boardOf(sessionId: string): Pick<CollabBoard, "read" | "post" | "sessionId">;
  /** 写一条失败记录（与面板同一条路径）。缺省直接 board.post。 */
  writeFailure?(sessionId: string, text: string): void;
  now?: () => number;
  log?: (message: string) => void;
  /** 账本最多留几条（按会话，FIFO）；黑板长命，账本不必无限长。 */
  maxClaims?: number;
  /** 研判层：给了才会把"只说了目标"的记录变成派工。缺省不研判（只在人点名时工作）。 */
  router?: WatchRouter;
  /** 研判记录的作者署名：必须是"人"，否则下一轮 pendingGoals 认不出来。 */
  goalAuthor?: { id: string; name: string; role: "user" };
}

const DEFAULT_MAX_CLAIMS = 2_000;
/** 值守员写失败记录的署名：role=parent 让它走"宿主派过"那条路，面板不再兜一手。 */
const WATCH_FAIL_AUTHOR = { id: "watch", name: "值守员", role: "parent" as const };

export function watchLedgerPath(stateDir: string): string {
  return join(stateDir, "watch", "ledger.json");
}

export function readLedger(stateDir: string): WatchLedger {
  const file = watchLedgerPath(stateDir);
  if (!existsSync(file)) return { sessions: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as WatchLedger;
    if (!parsed || typeof parsed !== "object" || !parsed.sessions) return { sessions: {} };
    return { sessions: parsed.sessions };
  } catch {
    /* 账本坏了就当空账本：最坏后果是把黑板重放一遍（再派一次已完成的活），
       比"读不动就永远不派"好 —— 后者会让值守员静默失效而没人发现。 */
    return { sessions: {} };
  }
}

export function writeLedger(stateDir: string, ledger: WatchLedger): void {
  const file = watchLedgerPath(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(ledger), "utf8");
}

/** 账本里这个席位的进度：返回已处理过的最大 seq（没有就是 0）。 */
export function claimedThrough(ledger: WatchLedger, sessionId: string, seatId: string): number {
  let through = 0;
  for (const claim of ledger.sessions[sessionId] ?? []) {
    if (claim.seatId === seatId && claim.seq > through) through = claim.seq;
  }
  return through;
}

/**
 * 这一轮真正要动手的派活 —— pendingSeatSpawns 再加上「账本里还没处理过」。
 *
 * 为什么不能只靠板上的失败记录：失败记录只挡失败，**成功的派活没有任何记录在板上**
 * （席位正常工作时不写板）。面板靠 ref 记这一轮，Host 靠账本记一辈子。
 */
export function watchableAssignments(
  ledger: WatchLedger,
  sessionId: string,
  board: readonly BoardEntry[],
): SeatSpawn[] {
  return pendingSeatSpawns(board).filter((spawn) => spawn.seq > claimedThrough(ledger, sessionId, spawn.seatId));
}

/** 记一笔；同一席位只留最新的 maxClaims 条里最靠后的那些，避免账本无限长。 */
export function claim(ledger: WatchLedger, sessionId: string, row: WatchClaim, maxClaims = DEFAULT_MAX_CLAIMS): WatchLedger {
  const rows = [...(ledger.sessions[sessionId] ?? []), row];
  const trimmed = rows.length > maxClaims ? rows.slice(rows.length - maxClaims) : rows;
  return { sessions: { ...ledger.sessions, [sessionId]: trimmed } };
}

/**
 * 扫一遍某个会话的黑板，把该拉起的派活拉起来。返回这一轮做了什么（测试与日志共用）。
 *
 * 只认**人写的**那一路：`hostDispatchesIt` 为真的记录已经由模型侧写板时刻派过。
 */
export async function sweepSession(deps: WatchDeps, sessionId: string): Promise<WatchClaim[]> {
  const now = deps.now ?? Date.now;
  const board = deps.boardOf(sessionId);
  const ledger = readLedger(deps.stateDir);
  let entries = board.read({ limit: 200 }).entries as BoardEntry[];

  /* 先研判、再派活：研判写完的 assign 记录要参与后一段，否则要多等一轮才拉起席位。 */
  if (deps.router) {
    const scored = await assessGoals(deps, sessionId, board, entries);
    if (scored) entries = board.read({ limit: 200 }).entries as BoardEntry[];
  }
  /* 人写的派活：pendingSeatSpawns 已经按席位只留最新、且剔除了 Host 派过与已失败的。 */
  const humanOnly = entries.filter((entry) => !hostDispatchesIt(entry));
  const todo = watchableAssignments(ledger, sessionId, humanOnly).filter((spawn) => {
    /* 再确认一次它确实来自人：万一 pendingSeatSpawns 的判据将来变宽，这里不跟着漂。 */
    const source = entries.find((entry) => entry.seq === spawn.seq);
    return source ? parseSeatAssignment(source) !== null && !hostDispatchesIt(source) : false;
  });

  const done: WatchClaim[] = [];
  for (const spawn of todo) {
    const seat = findSeat(spawn.seatId);
    if (!seat) continue;
    /* 席位已在场 = 正常接替，记一笔跳过，不算失败，也不写板。 */
    if (deps.seated?.(seat.name)) {
      const row: WatchClaim = { seatId: spawn.seatId, seq: spawn.seq, at: now(), outcome: "skipped" };
      writeLedger(deps.stateDir, claim(readLedger(deps.stateDir), sessionId, row));
      done.push(row);
      continue;
    }
    try {
      const result = await deps.spawn({ name: seat.name, task: seatBriefing(seat, spawn.text) });
      if (!result.ok) throw new Error(result.error ?? result.text ?? "派活失败");
      const row: WatchClaim = { seatId: spawn.seatId, seq: spawn.seq, at: now(), outcome: "done" };
      writeLedger(deps.stateDir, claim(readLedger(deps.stateDir), sessionId, row));
      done.push(row);
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : String(cause);
      /* 失败必须留痕（否则「发出去以后什么都没发生」），但一次派活只写一条。 */
      if (!alreadyTried(entries, spawn)) {
        const text = seatFailText(seat.name, raw);
        if (deps.writeFailure) deps.writeFailure(sessionId, text);
        else board.post({ author: WATCH_FAIL_AUTHOR, kind: "note", text, refs: [DISPATCH_FAILED_REF] });
      }
      const row: WatchClaim = { seatId: spawn.seatId, seq: spawn.seq, at: now(), outcome: "failed" };
      writeLedger(deps.stateDir, claim(readLedger(deps.stateDir), sessionId, row));
      done.push(row);
    }
  }
  return done;
}

/**
 * 把这一轮该研判的目标研判掉，并把结论写回黑板。
 *
 * 两个写回：
 *   - 派工：`kind="note"` + refs `["assign:<seat>"]`，作者是人（role=user）——
 *     这样下一段 pendingSeatSpawns 认得出来、面板也认得出来；
 *   - 研判留痕：refs 里加 `goal:assessed`，挡下一轮重复调模型。
 *
 * 为什么作者写成"人"而不是"值守员"：pendingSeatSpawns 会跳过 hostDispatchesIt 为真的
 * 记录（模型写板 = Host 已经派过）。研判出来的这条**还没有人派过**，必须让下一段接手，
 * 所以它是"人下的派工"——正文里已经写明是调度给的，别在作者字段上再藏一道。
 * 失败记录（seatFailText）才用 parent，那是"这件事已经处理过"的事实。
 */
async function assessGoals(
  deps: WatchDeps,
  sessionId: string,
  board: Pick<CollabBoard, "read" | "post" | "sessionId">,
  entries: readonly BoardEntry[],
): Promise<boolean> {
  const router = deps.router!;
  const goals = router.goals(entries);
  if (!goals.length) return false;
  const author = deps.goalAuthor ?? { id: "router", name: "调度", role: "user" as const };
  const ledger = readLedger(deps.stateDir);
  let wrote = false;
  for (const goal of goals) {
    /* 账本里的 seq 是"处理过哪些目标"：与席位账本分开命名（target:<seq>），不复用席位键。 */
    if (claimedThrough(ledger, sessionId, TARGET_KEY) >= goal.seq) continue;
    const routed = await router.route(goal);
    if (routed) {
      board.post({
        author: { id: author.id, name: author.name, role: author.role },
        kind: "note",
        text: routed.text,
        refs: ["assign:" + routed.seatId, router.assessedRef],
      });
      deps.log?.(`[collab-watch] ${sessionId} 目标 #${goal.seq} → 派给 ${routed.seatId}`);
    }
    writeLedger(deps.stateDir, claim(readLedger(deps.stateDir), sessionId, {
      seatId: TARGET_KEY,
      seq: goal.seq,
      at: (deps.now ?? Date.now)(),
      outcome: routed ? "done" : "skipped",
    }));
    wrote = true;
  }
  return wrote;
}

/**
 * 目标账本的键。
 *
 * 复用 SeatClaim 的形状（seatId/seq/outcome）而不是再建一张表：账本只有一个，
 * 语义也只有一句「这个 seq 处理过了」。用 `;target` 前缀保证它永远撞不上真的席位 id
 * （席位列名不含 ';'，见 TEAM_SEATS）。
 */
const TARGET_KEY = ";target";

/** 值守员的循环句柄。 */
export interface WatchLoop {
  stop(): void;
}

/**
 * 起一个定时扫的循环。
 *
 * 用什么发现会话：没有人值守时也没有人会告诉我们"现在有哪些会话"，
 * 所以由调用方每轮给出（AgentHost 的 `listSessions()` 或黑板目录里的文件名）。
 * 这样值守员不依赖 SDK、不依赖面板打开与否。
 */
export function startWatchLoop(
  deps: WatchDeps & { sessions: () => string[]; intervalMs?: number },
): WatchLoop {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      for (const sessionId of deps.sessions()) {
        const changes = await sweepSession(deps, sessionId);
        for (const change of changes) {
          deps.log?.(`[collab-watch] ${sessionId} 席位 ${change.seatId} #${change.seq} → ${change.outcome}`);
        }
      }
    } catch (error) {
      deps.log?.(`[collab-watch] 扫描失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), deps.intervalMs ?? 5_000);
    }
  };
  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
