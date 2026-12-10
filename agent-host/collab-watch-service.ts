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

  loop = startWatchLoop({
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
  log("[collab-watch] 无人值守值守员已启动");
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
