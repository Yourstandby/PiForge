/**
 * 值守员的生产接线：把 `collab-watch` 的三个依赖接到真的黑板、真的子 Agent 上。
 *
 * 为什么单独一个文件：`collab-watch.ts` 是纯编排（测试里全注入），
 * 这里的每一行都依赖 Host 的具体实现（agentDir、rpc 会话表、spawnSubagent），
 * 混在一起会让"账本对不对"这种逻辑没法在没有 SDK 的环境里测。
 *
 * 开关与语义：
 *   - `PIFORGE_COLLAB_WATCH=1` 才起（默认关：开了会在无人值守时真的拉起席位、烧 token）；
 *   - 扫哪些会话：rpc 里活着的会话 ∪ 黑板目录里出现过的会话文件 —— 无人值守时
 *     会话可能一个都不活，但黑板文件还在，派活也还在；
 *   - 父会话：优先用该黑板对应的活会话；一个都不活时**不派**（宁可留痕等
 *     人回来，也不拿假 id 派出去 —— 这与 createSubagentSpawn 的判据一致）。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./agent-dir.ts";
import { getCollabBoard } from "./collab-board.ts";
import { startWatchLoop, type WatchLoop } from "./collab-watch.ts";
import { assignText, routeGoal, pendingGoals, GOAL_ASSESSED_REF } from "./collab-goal.ts";
import type { WatchRouter } from "./collab-watch.ts";
import { createTextComplete } from "./superagent/adapters/subagent-complete.ts";

let loop: WatchLoop | undefined;

/** 黑板目录里出现过会话 id（文件名去掉 .jsonl）。目录不存在就是空。 */
function boardSessionIds(agentDir: string): string[] {
  try {
    return readdirSync(join(agentDir, "collab"))
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => file.slice(0, -".jsonl".length));
  } catch {
    return [];
  }
}

export interface WatchStartOptions {
  /** 测试注入：会话表。缺省读 rpc 会话 + 黑板目录。 */
  sessions?: () => string[];
  intervalMs?: number;
  log?: (message: string) => void;
}

export async function startCollabWatch(options: WatchStartOptions = {}): Promise<WatchLoop | undefined> {
  if (loop) return loop;
  if (process.env.PIFORGE_COLLAB_WATCH !== "1") return undefined;
  const log = options.log ?? ((message: string) => console.log(message));
  const [{ spawnSubagent }, { listRpcSessions }] = await Promise.all([
    import("./subagents.ts"),
    import("./rpc-manager.ts"),
  ]);
  const agentDir = getAgentDir();
  const sessions =
    options.sessions ??
    (() => {
      const ids = new Set<string>(boardSessionIds(agentDir));
      for (const session of listRpcSessions()) ids.add(session.sessionId);
      return [...ids];
    });

  /**
   * 研判层：只在 PIFORGE_COLLAB_ROUTE=1 时接上。
   *
   * 为什么要单独一个开关：它会在没人开面板时**真的调模型**（一次研判 = 一次短会话），
   * 和"拉起已经是人点过名的派活"是两个成本量级。想试无人值守先开 WATCH，确认账本没问题，
   * 再开 ROUTE 让它自己判断该派给谁。
   */
  const router: WatchRouter | undefined = process.env.PIFORGE_COLLAB_ROUTE === "1"
    ? {
        goals: (board) => pendingGoals(board),
        assessedRef: GOAL_ASSESSED_REF,
        route: async (goal) => {
          const complete = await routeComplete();
          const decision = await routeGoal({ complete, log }, goal);
          return decision.kind === "assign" ? { seatId: decision.seatId, text: assignText(decision) } : null;
        },
      }
    : undefined;
  loop = startWatchLoop({
    ...(router ? { router } : {}),
    stateDir: join(agentDir, "collab"),
    ...(options.intervalMs ? { intervalMs: options.intervalMs } : {}),
    log,
    sessions,
    boardOf: (sessionId: string) => getCollabBoard(agentDir, sessionId),
    /* 席位已在场就不必再拉一份：AgentHost 的会话表里同名且活着的就是它。 */
    seated: (seatName: string) =>
      listRpcSessions().some((session) => session.isAlive() && sessionDisplayName(session).toLowerCase() === seatName.toLowerCase()),
    spawn: async ({ name, task }) => {
      /* 父会话必须活着：spawnSubagent 需要一个真的 parentSessionId。没有就明确失败（留痕），
         不拿假 id 派出去 —— 判据与 createSubagentSpawn 一致。 */
      const parent = listRpcSessions()[0];
      if (!parent) return { ok: false, text: "", error: "没有活着的会话当父级，等人回来再派" };
      const result = await spawnSubagent({ name, task, cwd: process.cwd(), parentSessionId: parent.sessionId });
      return { ok: result.ok !== false, text: result.text ?? "", ...(result.error ? { error: String(result.error) } : {}) };
    },
  });
  log("[collab-watch] 无人值守值守员已启动" + (process.env.PIFORGE_COLLAB_ROUTE === "1" ? "（含目标研判：人只说目标，调度员判断派给谁）" : ""));
  return loop;
}

/**
 * 会话的显示名。
 *
 * rpc 会话对象上没有稳定暴露的"名字"字段（它包的是 SDK 内部对象），
 * 所以取几个已知位置里能读到的那一个；都没有就当匿名 —— 匿名不会被当成席位，
 * 后果只是"以为席位不在场、再拉一次"，而 spawn 本身对重名是幂等的。
 */
function sessionDisplayName(session: unknown): string {
  const row = session as { name?: unknown; displayName?: unknown; title?: unknown; inner?: { name?: unknown; title?: unknown } };
  const value = row.name ?? row.displayName ?? row.title ?? row.inner?.name ?? row.inner?.title;
  return typeof value === "string" ? value.trim() : "";
}

export function stopCollabWatch(): void {
  loop?.stop();
  loop = undefined;
}

/**
 * 研判用的文本补全。
 *
 * 与 superagent 的研判同一个做法（createTextComplete 包一次短会话），但这里不走
 * GitHub 那条线、也不建工单库：它只回答一句「这活该给谁」。父会话必须活着 ——
 * 没有父级的子会话 spawnSubagent 会直接拒（判据在 subagents.ts），
 * 所以这里先给出可读的失败原因，让人在日志里看到"为什么没研判"，而不是静默。
 */
async function routeComplete(): Promise<(prompt: string) => Promise<string>> {
  const [{ spawnSubagent }, { listRpcSessions }] = await Promise.all([
    import("./subagents.ts"),
    import("./rpc-manager.ts"),
  ]);
  return createTextComplete({
    run: async ({ prompt }: { prompt: string }) => {
      const parent = listRpcSessions()[0];
      if (!parent) throw new Error("没有活着的会话，研判无法进行");
      const result = await spawnSubagent({ name: "collab-router", task: prompt, cwd: process.cwd(), parentSessionId: parent.sessionId });
      return result.text;
    },
  });
}
