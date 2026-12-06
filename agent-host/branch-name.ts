/**
 * worker 分支名的唯一解析点。
 *
 * 解决的问题：仓库里曾经并存两套命名 —— 运行时写死 `piforge/orchestrator-<id>`，
 * 而契约切片里声明的是 `worker/<taskId>/<sliceId>`，离线合流脚本 `task-merge.mjs`
 * 只认后者。结果契约里的 `branchName` 字段**声明了但运行时从不消费**，
 * 人工并行冲刺和自动 loop 各走一条互不相认的路。
 *
 * 这里把"一个工作树 = 一个分支"作为唯一规则，名字按下面的顺序解析：
 *   1. 调用方显式给的 `branchName` —— 说了算。
 *   2. 能归到**唯一一片**切片 → `worker/<taskId>/<sliceId>`（或切片自己声明的名字）。
 *      离线合流脚本认这个形状。
 *   3. 归不到唯一一片（多片命中/没有路径）→ `task/<taskId>`。
 *      多片命中本身说明切分错了，但分支名不该是报错的地方 —— 闸门已经拦过一次。
 *   4. 连契约都没有 → null，调用方用原来的默认名。
 *
 * 为什么不猜"最近修改的契约"：那是拿 mtime 赌它就是当前任务，猜错时会静默建一个
 * 名字对不上的分支。只用契约里写死的事实（active.json 指针 + paths 归属）。
 */
import { existsSync, readFileSync } from "node:fs";
import {
  contractPathFor,
  extractTaskPaths,
  matchSlicesByPaths,
  readActivePointer,
} from "./task-contract-gate.ts";

export type BranchNameSource = "explicit" | "slice" | "task" | "none";

export interface BranchNameInput {
  cwd: string;
  explicit?: string | null;
  taskId?: string | null;
  task?: string | null;
}

export interface BranchNameResolution {
  /** null = 没有可信来源，调用方用自己的默认名。 */
  branchName: string | null;
  source: BranchNameSource;
  taskId: string | null;
  sliceId: string | null;
  /** 为什么是这个结果，给人看的。 */
  reason: string;
}

/**
 * 把任意字符串收成 git 能接受的分支名。
 *
 * git 拒绝：空格、`~^:?*[\\`、`..`、开头结尾的 `/` 与 `.`、连续 `/`、
 * 结尾的 `.lock`。契约是手写的，这些字符迟早会混进来，而 `git worktree add`
 * 失败时报的错跟"契约写错"毫无关联，非常难查。
 */
export function sanitizeBranchName(raw: string): string {
  let out = String(raw ?? "").trim();
  out = out.replace(/[\s~^:?*[\]\\@{]+/g, "-");
  out = out.replace(/\.{2,}/g, ".");
  out = out.replace(/\/{2,}/g, "/");
  out = out.replace(/-{2,}/g, "-");
  out = out.replace(/^[./-]+/, "");
  out = out.replace(/[./-]+$/, "");
  out = out.replace(/\.lock$/i, "");
  return out;
}

interface ContractSlice {
  id: string;
  branchName: string;
}

function readSlices(raw: string): ContractSlice[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const slices = (parsed as { slices?: unknown })?.slices;
  if (!Array.isArray(slices)) return [];
  const out: ContractSlice[] = [];
  for (const item of slices) {
    const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const id = String(entry.id ?? "").trim();
    if (!id) continue;
    out.push({ id, branchName: String(entry.branchName ?? "").trim() });
  }
  return out;
}

export function resolveBranchName(input: BranchNameInput): BranchNameResolution {
  const explicit = sanitizeBranchName(input.explicit ?? "");
  if (explicit) {
    return { branchName: explicit, source: "explicit", taskId: null, sliceId: null, reason: "调用方显式指定" };
  }

  const taskId = String(input.taskId ?? "").trim() || readActivePointer(input.cwd);
  if (!taskId) {
    return {
      branchName: null,
      source: "none",
      taskId: null,
      sliceId: null,
      reason: "没有 taskId，也读不到 .pi/tasks/active.json 指针",
    };
  }

  const file = contractPathFor(input.cwd, taskId);
  if (!existsSync(file)) {
    return {
      branchName: null,
      source: "none",
      taskId,
      sliceId: null,
      reason: `${taskId} 没有契约，无从取名`,
    };
  }

  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    return {
      branchName: null,
      source: "none",
      taskId,
      sliceId: null,
      reason: `契约读不出来：${String(error)}`,
    };
  }

  const taskPaths = extractTaskPaths(input.task ?? "");
  const hits = matchSlicesByPaths(raw, taskPaths).slices;
  const taskLevel = sanitizeBranchName(`task/${taskId}`);

  if (hits.length === 1) {
    const sliceId = hits[0] as string;
    const declared = readSlices(raw).find((slice) => slice.id === sliceId)?.branchName ?? "";
    const branchName = sanitizeBranchName(declared) || sanitizeBranchName(`worker/${taskId}/${sliceId}`);
    return {
      branchName: branchName || taskLevel,
      source: "slice",
      taskId,
      sliceId,
      reason: declared ? `切片 ${sliceId} 自己声明了分支名` : `按路径归到切片 ${sliceId}`,
    };
  }

  if (hits.length > 1) {
    return {
      branchName: taskLevel,
      source: "task",
      taskId,
      sliceId: null,
      reason: `一次派活命中了多片（${hits.join(", ")}），切分有问题；退回任务级分支`,
    };
  }

  return {
    branchName: taskLevel,
    source: "task",
    taskId,
    sliceId: null,
    reason: taskPaths.length === 0 ? "brief 里没写要改的路径，无法归属切片" : "没有任何切片覆盖这些路径",
  };
}
