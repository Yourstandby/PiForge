/**
 * Spawn 前的任务契约闸门（fail-fast 子集）。
 *
 * 完整判据在 scripts/task-contract.mjs，总工必须先跑 npm run task:check。
 * 这里只重实现 spawn 时机能立刻判死的几条：契约存在 / 结构完整 / 路径不相交 /
 * 无致命假设 / 无跨片引用。
 *
 * 同步义务：改这些判据必须同时改 scripts/task-contract.mjs，两边各有测试锁住。
 * 之所以不共享实现：agent-host 是独立打包产物，运行时看不到 scripts/。
 */
import { readFileSync, readdirSync } from "node:fs";
import { auditSliceBrief } from "../lib/collab/task-brief.ts";
import { join } from "node:path";

/** 关闭闸门的开关（v3 会接到设置面板；当前用环境变量，off 即跳过）。 */
export const CONTRACT_GATE_ENV = "PIFORGE_TASK_CONTRACT_GATE";

export interface ContractGateVerdict {
  ok: boolean;
  read: boolean;
  code?: string;
  message?: string;
  warnings: string[];
}

export interface TaskContractGateInput {
  cwd: string;
  taskId?: string;
  /** spawn 的任务文本。没传 taskId 时用它里面的路径反查归属 —— 不猜，只看契约声明的 paths。 */
  task?: string;
  gateEnabled?: boolean;
}

export interface DiscoveredContract {
  taskId: string;
  file: string;
  raw: string;
}

export interface OwnerMatch {
  taskId: string;
  sliceId: string;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ASSUMPTION_LOCAL_LIMIT = 4;

export function isGateEnabled(): boolean {
  return String(process.env[CONTRACT_GATE_ENV] ?? "").trim().toLowerCase() !== "off";
}

export function contractPathFor(cwd: string, taskId: string): string {
  return join(cwd, ".pi", "tasks", taskId, "contract.json");
}

export function tasksDir(cwd: string): string {
  return join(cwd, ".pi", "tasks");
}

/** 显式指针：`.pi/tasks/active.json` = { "taskId": "..." }。有就只信它，不再猜。 */
export function readActivePointer(cwd: string): string {
  try {
    const parsed = JSON.parse(readFileSync(join(tasksDir(cwd), "active.json"), "utf8")) as { taskId?: unknown };
    return String(parsed.taskId ?? "").trim();
  } catch {
    return "";
  }
}

export function discoverContracts(cwd: string): DiscoveredContract[] {
  let names: string[] = [];
  try {
    names = readdirSync(tasksDir(cwd), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const found: DiscoveredContract[] = [];
  for (const name of names) {
    const file = contractPathFor(cwd, name);
    try {
      found.push({ taskId: name, file, raw: readFileSync(file, "utf8") });
    } catch {
      continue;
    }
  }
  return found;
}

/**
 * 从任务文本里提取「这次要改的路径」。保守：必须带 /，排除元数据目录。
 * 提取不到就判无法归属 —— 那说明 brief 没写清范围，本来也不该放行。
 */
export function extractTaskPaths(task: string | undefined): string[] {
  const found = new Set<string>();
  for (const raw of String(task ?? "").split(/[\s\x60"'()（）\[\]，。；、,:;<>]+/)) {
    if (!raw || /^[a-z]+:\/\//i.test(raw)) continue;
    // 先按原始 token 排除元数据目录，再清洗前导 "./" —— 否则 ".pi/x" 会被清成 "pi/x" 而漏排除。
    const trimmedSlash = raw.replace(/^\.\//, "");
    if (/(^|\/)(\.pi|node_modules|\.git|out|release)\//.test(trimmedSlash)) continue;
    const token = trimmedSlash.replace(/[,，。]+$/, "").replace(/\/+$/, "");
    if (!token.includes("/")) continue;
    found.add(token);
  }
  return [...found];
}

function pathInside(candidate: string, scope: string): boolean {
  const inner = candidate.replace(/\/+$/, "");
  const outer = scope.replace(/\/+$/, "");
  if (!inner || !outer) return false;
  return inner === outer || inner.startsWith(outer + "/");
}

/**
 * 把每个任务路径归到覆盖它的 slice 上。
 * 返回命中的 slice 集合，以及没有任何 slice 覆盖的路径（那些说明这次的活不在契约里）。
 */
export function matchSlicesByPaths(raw: string, taskPaths: string[]): { slices: string[]; uncovered: string[] } {
  if (taskPaths.length === 0) return { slices: [], uncovered: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { slices: [], uncovered: [] };
  }
  const contract = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const slices = Array.isArray(contract.slices) ? contract.slices : [];
  const scopesById = new Map<string, string[]>();
  for (const item of slices) {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const id = String(entry.id ?? "").trim();
    const scopes = (Array.isArray(entry.paths) ? entry.paths : []).map(normalizePath).filter(Boolean);
    if (id && scopes.length > 0) scopesById.set(id, scopes);
  }
  const hits = new Set<string>();
  const uncovered: string[] = [];
  for (const target of taskPaths) {
    const owner = [...scopesById.entries()].find(([, scopes]) => scopes.some((scope) => pathInside(target, scope)));
    if (owner) hits.add(owner[0]);
    else uncovered.push(target);
  }
  return { slices: [...hits], uncovered };
}

export function normalizePath(value: unknown): string {
  return String(value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

export function pathsOverlap(a: unknown, b: unknown): boolean {
  const left = normalizePath(a);
  const right = normalizePath(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.startsWith(right + "/") || right.startsWith(left + "/");
}

export function mentionsId(haystack: string, id: string): boolean {
  if (!haystack || !id) return false;
  return haystack.split(/[^A-Za-z0-9_-]+/).includes(id);
}

interface SliceShape {
  id: string;
  owner: string;
  paths: string[];
  verify: string[];
  dependsOn: string[];
  brief: string;
}

function readSlices(raw: unknown): { slices: SliceShape[]; error?: ContractGateVerdict } {
  const list = Array.isArray(raw) ? raw : [];
  if (list.length === 0) {
    return { slices: [], error: { ok: false, read: true, code: "E_CONTRACT_SLICES", message: "契约没有切片", warnings: [] } };
  }
  const slices: SliceShape[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index] && typeof list[index] === "object" ? (list[index] as Record<string, unknown>) : {};
    const id = String(entry.id ?? "").trim();
    if (!ID_PATTERN.test(id)) {
      return {
        slices: [],
        error: { ok: false, read: true, code: "E_CONTRACT_SLICE", message: "第 " + (index + 1) + " 个切片 id 非法", warnings: [] },
      };
    }
    const verifyInput = Array.isArray(entry.verify) ? entry.verify : typeof entry.verify === "string" ? [entry.verify] : [];
    slices.push({
      id,
      owner: String(entry.owner ?? id).trim(),
      paths: (Array.isArray(entry.paths) ? entry.paths : []).map(normalizePath).filter(Boolean),
      verify: verifyInput.map((cmd) => String(cmd).trim()).filter(Boolean),
      dependsOn: (Array.isArray(entry.dependsOn) ? entry.dependsOn : []).map((dep) => String(dep).trim()).filter(Boolean),
      brief: String(entry.brief ?? ""),
    });
  }
  return { slices };
}

export function evaluateTaskContract(raw: string, expectedTaskId: string): ContractGateVerdict {
  const warnings: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, read: true, code: "E_CONTRACT_JSON", message: "契约不是合法 JSON", warnings };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, read: true, code: "E_CONTRACT_JSON", message: "契约必须是对象", warnings };
  }
  const contract = parsed as Record<string, unknown>;
  const taskId = String(contract.taskId ?? "").trim();
  if (taskId !== expectedTaskId) {
    return {
      ok: false,
      read: true,
      code: "E_CONTRACT_TASK_ID",
      message: "契约 taskId 是 " + (taskId || "(空)") + "，与传入的 " + expectedTaskId + " 不一致",
      warnings,
    };
  }

  const { slices, error } = readSlices(contract.slices);
  if (error) return error;

  const ids = slices.map((slice) => slice.id);
  for (const slice of slices) {
    if (slice.paths.length === 0) {
      return { ok: false, read: true, code: "E_PATHS_EMPTY", message: slice.id + " 没有声明 paths", warnings };
    }
    if (slice.verify.length === 0) {
      return { ok: false, read: true, code: "E_VERIFY_EMPTY", message: slice.id + " 没有验收命令", warnings };
    }
    for (const cmd of slice.verify) {
      if (/(^|\s)--full(\s|$)/.test(cmd)) warnings.push(slice.id + " 用了 --full：并行切片应改用 --changed");
    }
    /*
     * 任务书契约（lib/collab/task-brief.ts）的警告级判据。
     * 警告而不是硬拒：现有契约的 brief 是自由文本，硬拒会把在跑的东西全卡死；
     * 进 warnings 就能被看见，等 brief 都按四段写了再谈升级。
     */
    if (slice.brief.trim().length > 0) {
      /* 空 brief 不审：既有契约的 brief 常为空，先只审写了的那批，不制造噪音。 */
      for (const problem of auditSliceBrief(slice.brief)) {
        warnings.push(slice.id + " 的 brief：" + problem);
      }
    }
  }

  for (let i = 0; i < slices.length; i += 1) {
    for (let j = i + 1; j < slices.length; j += 1) {
      for (const left of slices[i].paths) {
        for (const right of slices[j].paths) {
          if (pathsOverlap(left, right)) {
            return {
              ok: false,
              read: true,
              code: "E_PATHS_OVERLAP",
              message: slices[i].id + " 与 " + slices[j].id + " 的路径相交：" + left + " / " + right,
              warnings,
            };
          }
        }
      }
    }
  }

  for (const slice of slices) {
    const allowed = new Set([slice.id, ...slice.dependsOn]);
    const haystack = slice.brief + " " + slice.verify.join(" ") + " " + slice.owner;
    for (const other of ids) {
      if (allowed.has(other)) continue;
      if (mentionsId(haystack, other)) {
        return {
          ok: false,
          read: true,
          code: "E_CROSS_REF",
          message: slice.id + " 的 brief 引用了未声明依赖的切片 " + other + "：并行切片不能互看，改 dependsOn 做串行",
          warnings,
        };
      }
    }
  }

  const assumptions = Array.isArray(contract.assumptions) ? contract.assumptions : [];
  let fatal = 0;
  let local = 0;
  let unverified = 0;
  for (const item of assumptions) {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const kind = String(entry.kind ?? "local");
    if (kind === "fatal") fatal += 1;
    else if (kind === "verifiable") {
      if (!String(entry.verifiedBy ?? "").trim()) unverified += 1;
    } else local += 1;
  }
  if (fatal > 0) {
    return {
      ok: false,
      read: true,
      code: "E_ASSUMPTION_FATAL",
      message: "有 " + fatal + " 条致命假设（影响接口/契约/数据模型）：先问人再 spawn",
      warnings,
    };
  }
  if (local > ASSUMPTION_LOCAL_LIMIT) {
    return {
      ok: false,
      read: true,
      code: "E_ASSUMPTION_LOCAL",
      message: "局部假设 " + local + " 条 > 上限 " + ASSUMPTION_LOCAL_LIMIT,
      warnings,
    };
  }
  if (unverified > 0) {
    return {
      ok: false,
      read: true,
      code: "E_ASSUMPTION_UNVERIFIED",
      message: "有 " + unverified + " 条可自验假设没记 verifiedBy：能自己验证的不许问人",
      warnings,
    };
  }

  return { ok: true, read: true, warnings };
}

/**
 * spawn 前的闸门判定。
 * - 没传 taskId：跳过（向后兼容；其他会话不知道契约约定时不至于被拦）
 * - 传了 taskId 但契约不存在：拒绝（说明总工跳过了写契约）
 * - 传了 taskId 且契约在：按上面的子集判死
 */
export function checkTaskContractGate(input: TaskContractGateInput): ContractGateVerdict {
  const enabled = input.gateEnabled ?? isGateEnabled();
  if (!enabled) return { ok: true, read: false, warnings: ["契约闸门已关闭（" + CONTRACT_GATE_ENV + "=off）"] };

  const explicit = String(input.taskId ?? "").trim();
  let taskId = explicit;

  if (!taskId) {
    const contracts = discoverContracts(input.cwd);
    if (contracts.length === 0) {
      return { ok: true, read: false, warnings: ["没有任务契约：本次 spawn 未走闸门"] };
    }
    const active = readActivePointer(input.cwd);
    if (active) {
      taskId = active;
      const hit = contracts.find((item) => item.taskId === active);
      if (!hit) {
        return {
          ok: false,
          read: false,
          code: "E_CONTRACT_MISSING",
          message: ".pi/tasks/active.json 指向 " + active + "，但没有这份契约（指针过期了）",
          warnings: [],
        };
      }
    } else {
      const taskPaths = extractTaskPaths(input.task);
      if (taskPaths.length === 0) {
        return {
          ok: false,
          read: false,
          code: "E_NO_TASK_PATHS",
          message: "没传 taskId，而且 task 文本里提取不到要改的路径，无法判定归属：在 brief 里写清文件/目录，或显式传 taskId",
          warnings: [],
        };
      }
      const matches: OwnerMatch[] = [];
      const covered = new Set<string>();
      for (const contract of contracts) {
        const result = matchSlicesByPaths(contract.raw, taskPaths);
        for (const sliceId of result.slices) matches.push({ taskId: contract.taskId, sliceId });
        for (const target of taskPaths) if (!result.uncovered.includes(target)) covered.add(target);
      }
      const owners = [...new Set(matches.map((item) => item.taskId))];
      if (covered.size < taskPaths.length || matches.length === 0) {
        return {
          ok: false,
          read: false,
          code: "E_CONTRACT_NO_MATCH",
          message: "任务路径（" + taskPaths.slice(0, 3).join(", ") + "）不在任何契约的 paths 里：先补契约，或显式传 taskId 声明这次不走闸门",
          warnings: [],
        };
      }
      if (owners.length > 1) {
        return {
          ok: false,
          read: false,
          code: "E_CONTRACT_AMBIGUOUS",
          message: "任务路径同时落在多张契约里（" + owners.join(", ") + "）：先合并契约，或显式传 taskId",
          warnings: [],
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          read: false,
          code: "E_CROSS_SLICE",
          message: "任务路径覆盖了同一契约的多个切片（" + matches.map((m) => m.sliceId).join(", ") + "）：切分错了，一次 spawn 只能对一片",
          warnings: [],
        };
      }
      taskId = matches[0].taskId;
    }
  }

  const file = contractPathFor(input.cwd, taskId);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return {
      ok: false,
      read: false,
      code: "E_CONTRACT_MISSING",
      message: "传了 taskId=" + taskId + " 但找不到 " + file + "：先写契约（npm run task:check）再 spawn",
      warnings: [],
    };
  }
  return evaluateTaskContract(raw, taskId);
}
