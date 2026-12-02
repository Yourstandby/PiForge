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
import { readFileSync } from "node:fs";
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
  gateEnabled?: boolean;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ASSUMPTION_LOCAL_LIMIT = 4;

export function isGateEnabled(): boolean {
  return String(process.env[CONTRACT_GATE_ENV] ?? "").trim().toLowerCase() !== "off";
}

export function contractPathFor(cwd: string, taskId: string): string {
  return join(cwd, ".pi", "tasks", taskId, "contract.json");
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
  const taskId = String(input.taskId ?? "").trim();
  if (!taskId) {
    return { ok: true, read: false, warnings: ["没有传 taskId：本次 spawn 未走契约闸门"] };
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
