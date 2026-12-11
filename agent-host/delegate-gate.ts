/**
 * 派活闸门 —— 和产物闸门并列的第三类判据：产物闸门看"东西在不在"，
 * 这个看"这活该不该一个人干"。
 *
 * 三条纪律：
 * ① 纯函数：不读盘、不跑 git、不看时间，判据可以完整断言。
 * ② 按目录跨度判而不是按文件数判：同一个目录改 6 个文件仍是同一处改动，
 *    跨 2 个顶层目录才是"该拆给两个人"。
 * ③ 默认关闭，并且留一条明确逃逸：solo:<理由> 写在黑板 refs 里即可放行。
 *
 * A 主闸的接线在文件末尾「A 主闸接线」段：`guardToolCall()` 由
 * agent-host/desktop-approval-extension.ts 的 `pi.on("tool_call")` 调用。
 */

export interface DelegateState {
  /** 本会话已碰的文件，任意顺序、可重复。 */
  touched: readonly string[];
  /** 这一轮是否已经有过一次真实派活。 */
  delegated: boolean;
  /** 人写的独干声明（黑板 refs 里带 solo: 的那条）。 */
  soloReason?: string;
}

export type DelegateVerdict =
  | { allow: true; reason: "off" | "delegated" | "single-root" | "solo" }
  | { allow: false; reason: "delegate-required"; problem: string; roots: string[]; suggestion: string };

export interface DelegateOptions {
  enabled?: boolean;
  minRoots?: number;
}

/** 只有盘符绝对路径和仓库根文件算 "(root)"，其余取第一段。 */
const DRIVE_PREFIX = /^[A-Za-z]:/;

export function topLevelOf(path: string): string {
  let normalized = path.replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (!normalized) return "";
  const segments = normalized.split("/");
  const first = segments[0] ?? "";
  if (!first) return "(root)";
  if (DRIVE_PREFIX.test(first)) return "(root)";
  if (segments.length === 1) return "(root)";
  return first;
}

export function touchedRoots(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const path of paths) {
    const root = topLevelOf(path);
    if (!root || seen.has(root)) continue;
    seen.add(root);
    roots.push(root);
  }
  return roots;
}

export function isDelegateEnabled(env: Record<string, string | undefined>): boolean {
  const raw = (env.PIFORGE_DELEGATE ?? "").trim().toLowerCase();
  return raw === "1" || raw === "on" || raw === "true";
}

export function delegateVerdict(state: DelegateState, options?: DelegateOptions): DelegateVerdict {
  const enabled = options?.enabled ?? isDelegateEnabled(process.env);
  if (!enabled) return { allow: true, reason: "off" };
  if (state.soloReason?.trim()) return { allow: true, reason: "solo" };
  if (state.delegated) return { allow: true, reason: "delegated" };
  const roots = touchedRoots(state.touched);
  const minRoots = Math.max(2, options?.minRoots ?? 2);
  if (roots.length < minRoots) return { allow: true, reason: "single-root" };
  const problem = `这轮改了 ${roots.length} 个顶层目录（${roots.join(" / ")}），还没有任何一次派活。`;
  const suggestion =
    "跨目录的活拆开：用 fleet assign 逐席指定席位 / 任务 / 文件范围 / 验收命令；" +
    "确实不该拆，就在黑板 refs 里写 solo:<理由> 声明独干。";
  return { allow: false, reason: "delegate-required", problem, roots, suggestion };
}

export function delegateMessage(verdict: DelegateVerdict): string | null {
  if (verdict.allow) return null;
  return `${verdict.problem} ${verdict.suggestion}`;
}

/* ── A 主闸接线 ────────────────────────────────────────────────────────────
 * 真正落盘的位置在 SDK 内部：`tmp/pi170/package/dist/core/tools/write.js`、
 * `.../core/tools/edit.js`（execute 里直接 fs.writeFile），本仓库改不到；
 * 所以接线走仓库侧唯一能让**每一次工具调用**在执行前被看到的钩子：
 *   · agent-host/desktop-approval-extension.ts:360  `pi.on("tool_call")`  ← 接在这里
 *   · agent-host/rpc-manager.ts:2094 注册顺序（审批扩展排在护栏 / 调度之前，
 *     被审批拦下的调用不该先占调度槽位，派活闸门同理）
 * 接线只读"已有事实"：本进程里本轮已落盘的路径 + 本轮工具入参里有没有派活
 * （`assign:<seat>` / `fleet assign` / spawn 类工具）。不跑 git、不扫仓库；
 * 闸门没开时 `guardToolCall()` 第一行就 return null —— 未开闸的路径一字不改。
 */

/** 会落盘的工具名（SDK 的 write / edit，加常见别名与补丁工具）。 */
const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multiedit",
  "str_replace",
  "write_file",
  "create_file",
  "apply_patch",
  "patch",
]);

/** 入参里直接放路径的键（按常见程度排序）。 */
const PATH_KEYS = ["path", "file_path", "filePath", "filename", "file"] as const;

/** 入参里放补丁正文的键：路径只能从补丁头部读。 */
const PATCH_KEYS = ["patch", "diff", "text"] as const;

/** 派活一旦发生就整体放行：这些工具本身就是"叫别人干"。 */
const DELEGATE_TOOLS = new Set(["spawn_agent", "herdr_spawn", "spawn_subagent", "fleet", "fleet_assign"]);

/** 板上派活的文本形态（board-actions.ts:60 写出来的就是 `{assign: seat=task}`）。 */
const DELEGATE_TEXT = /(^|[^a-z])assign:[ \t]*\S|fleet[ \t]+assign/i;

/** 每轮最多记这么多条落盘路径，防长会话无限增长。 */
const MAX_TRACKED_PATHS = 400;

export function isWriteTool(toolName: string): boolean {
  return WRITE_TOOLS.has(toolName.trim().toLowerCase());
}

/** 从补丁正文里读目标文件（`*** Update File: x` / `+++ b/x` 两种头）。 */
function patchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const marked = /^\*\*\* (?:Update|Add|Delete) File:[ \t]*(.+)$/.exec(line);
    if (marked) {
      const path = (marked[1] ?? "").trim();
      if (path) paths.push(path);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim().replace(/^b\//, "");
      if (path && path !== "/dev/null") paths.push(path);
    }
  }
  return paths;
}

/** 这一次工具调用会落盘到哪些文件（不是写类工具 → 空数组）。 */
export function writeToolPaths(toolName: string, input: unknown): string[] {
  if (!isWriteTool(toolName)) return [];
  const record = (input ?? {}) as Record<string, unknown>;
  for (const key of PATH_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return [value.trim()];
  }
  for (const key of PATCH_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      const found = patchPaths(value);
      if (found.length > 0) return found;
    }
  }
  return [];
}

/** 这次调用算不算"派活"（spawn 类工具，或入参里写了板上派活的话术）。 */
export function looksDelegated(toolName: string, input: unknown): boolean {
  if (DELEGATE_TOOLS.has(toolName.trim().toLowerCase())) return true;
  if (input === null || input === undefined) return false;
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    return false;
  }
  return DELEGATE_TEXT.test(text);
}

/** 一轮的累积事实：纯内存，不读盘。 */
export interface DelegateRound {
  /** 记一次工具调用（写类工具记路径，派活类工具记 delegated）。 */
  observe(toolName: string, input: unknown): void;
  facts(): DelegateState;
  reset(): void;
}

export function createDelegateRound(): DelegateRound {
  let touched: string[] = [];
  let delegated = false;
  return {
    observe(toolName, input) {
      const paths = writeToolPaths(toolName, input);
      if (paths.length > 0) touched = [...touched, ...paths].slice(-MAX_TRACKED_PATHS);
      if (!delegated && looksDelegated(toolName, input)) delegated = true;
    },
    facts() {
      return { touched, delegated };
    },
    reset() {
      touched = [];
      delegated = false;
    },
  };
}

/**
 * A 主闸：`pi.on("tool_call")` 里调用，返回 `{block:true, reason}` 就是工具错误。
 * 默认关闭（`PIFORGE_DELEGATE` 未开时第一行返回 null，行为一字不改）。
 */
export function guardToolCall(
  round: DelegateRound,
  toolName: string,
  input: unknown,
  env: Record<string, string | undefined> = process.env,
  options: DelegateOptions = {},
): { block: true; reason: string } | null {
  if (!(options.enabled ?? isDelegateEnabled(env))) return null;
  round.observe(toolName, input);
  if (!isWriteTool(toolName)) return null;
  const verdict = delegateVerdict(round.facts(), { ...options, enabled: true });
  const message = delegateMessage(verdict);
  return message ? { block: true, reason: message } : null;
}
