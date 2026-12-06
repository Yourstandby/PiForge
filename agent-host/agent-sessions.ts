/**
 * 子 agent 的会话存储与回收。
 *
 * orchestrator worker 跑在一次性 Git 工作树（`~/.pi/orchestrator-worktrees/<仓库>-<8位hex>`）
 * 里。如果会话沿用 SDK 默认目录，它就会落进主 `sessions/` 根，而侧栏的
 * `groupProjects()` 只按 `session.cwd` 分组 —— 于是每个工作树都变成一个独立
 * 「项目」卡片，任务越多列表越长，工作树删掉后卡片仍赖着不走。
 *
 * 这里给子 agent 一个自己的根目录，并按「工作树是否还存在」回收死会话。
 * 判定不靠反解编码后的目录名（编码把 `/` 和 `-` 混在一起，不可逆），而是
 * 用目录名结尾的 8 位任务哈希去比对工作树列表。
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./agent-dir.ts";

/**
 * 与 SDK 的默认编码一致：`dist/core/session-manager.js` 的 getDefaultSessionDirPath。
 * 只替换路径分隔符与冒号，空格原样保留。
 */
export function encodeSessionDirName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function agentSessionsRoot(): string {
  return join(getAgentDir(), "sessions-subagents");
}

/** 某个工作树专属的会话目录。 */
export function agentSessionDir(cwd: string): string {
  return join(agentSessionsRoot(), encodeSessionDirName(cwd));
}

const WORKTREE_HASH = /-([0-9a-f]{8})--$/i;

/**
 * 删除工作树已不存在的子 agent 会话目录。
 *
 * 工作树根读不到时什么都不删：宁可留垃圾，也不能因为路径配置错了把会话清空。
 * 返回被删掉的目录名，方便日志与测试断言。
 */
export function pruneAgentSessions(worktreeRoot: string): string[] {
  const root = agentSessionsRoot();
  let alive: string[];
  try {
    alive = readdirSync(worktreeRoot);
  } catch {
    return [];
  }
  if (!existsSync(root)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(root)) {
    const match = WORKTREE_HASH.exec(name);
    if (!match) continue;
    if (alive.some((entry) => entry.endsWith(`-${match[1]}`))) continue;
    try {
      rmSync(join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      // 被别的进程占着：下次 spawn 再试。
    }
  }
  return removed;
}
