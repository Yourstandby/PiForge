#!/usr/bin/env node
/**
 * 任务契约：把「一个需求 -> N 个并行切片」的约定固化成机器可校验的 JSON。
 *
 * 设计约束（docs/task-contract.md）：
 *   1. JSON 是唯一事实源；Markdown 由它单向生成，禁止两边各写一份。
 *   2. spawn 之前必须通过 checkContract：路径不相交 / 验收可单跑 / 禁跨片引用 / 假设分级。
 *   3. 停手阈值与预算熔断也在这里判定，不交给「总工自己觉得还行」。
 *
 * 纯函数导出是为了可测：task-contract.test.mjs 锁住每条判据。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { DEFAULT_MAX_LINES, HARD_MAX_LINES, matchesPath } from "./check-diff-scope.mjs";

export const CONTRACT_VERSION = 1;
export const CONTRACT_DIR = ".pi/tasks";
export const CONTRACT_JSON = "contract.json";
export const CONTRACT_MD = "contract.md";
export const CONTRACT_MARKER = "<!-- 由 scripts/task-contract.mjs 从 contract.json 生成，勿手改 -->";

/** 假设分级阈值：致命项一条都不许留（影响接口/契约/验收），局部项只记账。 */
export const ASSUMPTION_LIMITS = { fatal: 0, local: 4 };

/** 停手阈值：返工次数与切片失败比例。 */
/**
 * 熔断阈值。
 *
 * 这里**只有**失败率："返工几次"那条已经删掉了 —— 它数的是次数，而次数区分不了
 * "agent 不够努力"和"契约本身写错了"。后者重派一百次也是同一个错，正确的判据是
 * **相同失败指纹连续出现**（见 agent-host/project-plan.ts 的 recordFailure）。
 */
export const STOP_LIMITS = { failureRatio: 0.5, warnRatio: 0.8 };

/**
 * 预算：**绝对上限**，0 = 不覆盖上一级的上限。
 *
 * 曾经有 softMultiple / hardMultiple / baselineTokens（相对"人工基线"的倍数）。
 * 基线是"人工做同一件事花多少 token"—— 这个数测不出来，乘一个假数字只会得到一个
 * 永不触发的熔断器（`3 × 0`）。项目级上限在 .pi/project.json 的 tokenCap，
 * 这里的 budget 是单个任务的覆盖值。
 */
export const DEFAULT_BUDGET = { tokenCap: 0, usdCap: 0 };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ASSUMPTION_KINDS = new Set(["verifiable", "local", "fatal"]);

export function normalizePath(value) {
  return String(value == null ? "" : value).trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/** 两个声明路径是否相交：相等，或一方是另一方的上级目录。 */
export function pathsOverlap(a, b) {
  const left = normalizePath(a);
  const right = normalizePath(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return matchesPath(left, right) || matchesPath(right, left);
}

/** 按非标识符字符切词后做精确比对，避免 w1 命中 w10，也避免正则转义。 */
export function mentionsId(haystack, id) {
  if (!haystack || !id) return false;
  const tokens = String(haystack).split(/[^A-Za-z0-9_-]+/);
  return tokens.includes(String(id));
}

export function parseContract(raw, source) {
  const where = source || "contract";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(where + " 不是合法 JSON：" + error.message);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(where + " 必须是对象");
  }
  const taskId = String(parsed.taskId || "").trim();
  if (!ID_PATTERN.test(taskId)) {
    throw new Error(where + " 的 taskId 非法（字母数字与 -_，最长 32）：" + JSON.stringify(parsed.taskId));
  }
  const rawSlices = Array.isArray(parsed.slices) ? parsed.slices : [];
  const slices = rawSlices.map((item, index) => {
    const entry = item && typeof item === "object" ? item : {};
    const id = String(entry.id || "").trim();
    if (!ID_PATTERN.test(id)) {
      throw new Error(where + " 的第 " + (index + 1) + " 个切片 id 非法：" + JSON.stringify(entry.id));
    }
    const paths = (Array.isArray(entry.paths) ? entry.paths : []).map(normalizePath).filter(Boolean);
    const verifyInput = Array.isArray(entry.verify) ? entry.verify : typeof entry.verify === "string" ? [entry.verify] : [];
    const verify = verifyInput.map((cmd) => String(cmd).trim()).filter(Boolean);
    const dependsOn = (Array.isArray(entry.dependsOn) ? entry.dependsOn : []).map((dep) => String(dep).trim()).filter(Boolean);
    return {
      id,
      owner: String(entry.owner || id).trim(),
      paths,
      verify,
      dependsOn,
      brief: String(entry.brief || ""),
      branchName: entry.branchName ? String(entry.branchName).trim() : "",
      diffLines: Number.isFinite(entry.diffLines) ? Number(entry.diffLines) : DEFAULT_MAX_LINES,
    };
  });
  const assumptions = (Array.isArray(parsed.assumptions) ? parsed.assumptions : []).map((item) => {
    const entry = item && typeof item === "object" ? item : {};
    return {
      kind: ASSUMPTION_KINDS.has(entry.kind) ? entry.kind : "local",
      text: String(entry.text || "").trim(),
      verifiedBy: String(entry.verifiedBy || "").trim(),
    };
  });
  return {
    version: Number(parsed.version || CONTRACT_VERSION),
    taskId,
    requirement: String(parsed.requirement || ""),
    integrationBranch: String(parsed.integrationBranch || "integration/" + taskId),
    slices,
    assumptions,
    /* 集成验证：合流之后在 integration 分支上跑的命令。与 slice.verify 分开 ——
       那验的是「切片自己那棵树」，这验的是「合起来之后」，混用会把「每片都绿」
       误当成「合起来也绿」。留空由调用方（plan_create / loop_run）用默认命令兜底，
       不是「不用验」。 */
    integrationVerify: (Array.isArray(parsed.integrationVerify)
      ? parsed.integrationVerify
      : typeof parsed.integrationVerify === "string" ? [parsed.integrationVerify] : []
    ).map((cmd) => String(cmd).trim()).filter(Boolean),
    budget: { ...DEFAULT_BUDGET, ...(parsed.budget && typeof parsed.budget === "object" ? parsed.budget : {}) },
    stop: { workers: slices.length, failed: 0, tokensUsed: 0, usdSpent: 0, ...(parsed.stop && typeof parsed.stop === "object" ? parsed.stop : {}) },
    notes: String(parsed.notes || ""),
  };
}

export function countAssumptions(assumptions) {
  const counts = { fatal: 0, local: 0, verifiable: 0, unverified: 0, total: 0 };
  for (const item of assumptions || []) {
    counts.total += 1;
    if (item.kind === "fatal") counts.fatal += 1;
    else if (item.kind === "verifiable") {
      counts.verifiable += 1;
      if (!item.verifiedBy) counts.unverified += 1;
    } else counts.local += 1;
  }
  return counts;
}

export function findCrossReferences(contract) {
  const issues = [];
  const ids = (contract.slices || []).map((slice) => slice.id);
  for (const slice of contract.slices || []) {
    const allowed = new Set([slice.id, ...slice.dependsOn]);
    const haystack = [slice.brief, slice.verify.join(" "), slice.owner].join(" ");
    for (const other of ids) {
      if (allowed.has(other)) continue;
      if (mentionsId(haystack, other)) issues.push({ slice: slice.id, references: other });
    }
  }
  return issues;
}

export function findCycle(slices) {
  const byId = new Map((slices || []).map((slice) => [slice.id, slice]));
  const state = new Map();
  const stack = [];
  let found = null;
  const visit = (id) => {
    if (found) return;
    const current = state.get(id);
    if (current === 2) return;
    if (current === 1) {
      found = stack.slice(stack.indexOf(id)).concat(id);
      return;
    }
    state.set(id, 1);
    stack.push(id);
    const slice = byId.get(id);
    for (const dep of slice ? slice.dependsOn : []) {
      if (byId.has(dep)) visit(dep);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const slice of slices || []) visit(slice.id);
  return found;
}

/** 合流顺序：依赖拓扑序；同层按 diff 行数升序（先合小的，早暴露冲突），再按 id 保确定性。 */
export function planMergeOrder(slices) {
  const byId = new Map((slices || []).map((slice) => [slice.id, slice]));
  const done = new Set();
  const order = [];
  const remaining = () => (slices || []).filter((slice) => !done.has(slice.id));
  while (order.length < (slices || []).length) {
    const ready = remaining().filter((slice) => slice.dependsOn.filter((dep) => byId.has(dep)).every((dep) => done.has(dep)));
    if (ready.length === 0) break;
    ready.sort((a, b) => a.diffLines - b.diffLines || a.id.localeCompare(b.id));
    for (const slice of ready) {
      order.push(slice);
      done.add(slice.id);
    }
  }
  return order;
}

export function checkContract(contract) {
  const errors = [];
  const warnings = [];
  const slices = contract.slices || [];
  if (slices.length === 0) errors.push({ code: "E_NO_SLICES", message: "至少需要一个切片" });

  const seen = new Map();
  for (const slice of slices) {
    if (seen.has(slice.id)) errors.push({ code: "E_SLICE_ID_DUP", slice: slice.id, message: "切片 id 重复：" + slice.id });
    seen.set(slice.id, slice);
    if (slice.paths.length === 0) {
      errors.push({ code: "E_PATHS_EMPTY", slice: slice.id, message: slice.id + " 没有声明 paths，越界检查会失效" });
    }
    if (slice.verify.length === 0) {
      errors.push({ code: "E_VERIFY_EMPTY", slice: slice.id, message: slice.id + " 没有验收命令，无法判断是否完成" });
    }
    for (const cmd of slice.verify) {
      if (/(^|\s)--full(\s|$)/.test(cmd)) {
        warnings.push({
          code: "W_VERIFY_FULL",
          slice: slice.id,
          message: slice.id + " 用了 --full：并行切片应当用 --changed 裁剪，否则合流时会互相干扰且昂贵",
        });
      }
    }
    if (slice.diffLines > HARD_MAX_LINES) {
      errors.push({ code: "E_DIFF_BUDGET", slice: slice.id, message: slice.id + " diff 预算 " + slice.diffLines + " 行 > 硬上限 " + HARD_MAX_LINES });
    }
  }

  for (let i = 0; i < slices.length; i += 1) {
    for (let j = i + 1; j < slices.length; j += 1) {
      const left = slices[i];
      const right = slices[j];
      for (const a of left.paths) {
        for (const b of right.paths) {
          if (pathsOverlap(a, b)) {
            errors.push({
              code: "E_PATHS_OVERLAP",
              message: left.id + " 与 " + right.id + " 的路径相交：" + a + " / " + b + "（切分错了：先合并任务，或重切）",
            });
          }
        }
      }
    }
  }

  for (const slice of slices) {
    for (const dep of slice.dependsOn) {
      if (!seen.has(dep)) errors.push({ code: "E_DEP_UNKNOWN", slice: slice.id, message: slice.id + " 依赖不存在的切片：" + dep });
      if (dep === slice.id) errors.push({ code: "E_DEP_SELF", slice: slice.id, message: slice.id + " 依赖自己" });
    }
  }
  const cycle = findCycle(slices);
  if (cycle) errors.push({ code: "E_DEP_CYCLE", message: "切片依赖成环：" + cycle.join(" -> ") });

  for (const issue of findCrossReferences(contract)) {
    errors.push({
      code: "E_CROSS_REF",
      slice: issue.slice,
      message:
        issue.slice + " 的 brief/验收引用了未声明依赖的切片 " + issue.references +
        "：并行切片之间不能互看，要么去掉引用，要么写进 dependsOn 改成串行两轮",
    });
  }

  const counts = countAssumptions(contract.assumptions || []);
  if (counts.fatal > ASSUMPTION_LIMITS.fatal) {
    errors.push({ code: "E_ASSUMPTION_FATAL", message: "有 " + counts.fatal + " 条致命假设（影响接口/契约/数据模型）：必须先问人再 spawn" });
  }
  if (counts.local > ASSUMPTION_LIMITS.local) {
    errors.push({ code: "E_ASSUMPTION_LOCAL", message: "局部假设 " + counts.local + " 条 > 上限 " + ASSUMPTION_LIMITS.local + "：先收敛再派活" });
  }
  if (counts.unverified > 0) {
    errors.push({ code: "E_ASSUMPTION_UNVERIFIED", message: "有 " + counts.unverified + " 条可自验假设没记 verifiedBy：能自己验证的不许问人" });
  }

  return { ok: errors.length === 0, errors, warnings, assumptionCounts: counts };
}

export function evaluateStop(stop, budget) {
  const state = stop && typeof stop === "object" ? stop : {};
  const limits = budget && typeof budget === "object" ? budget : {};
  const reasons = [];
  const warnings = [];
  const workers = Math.max(1, Number(state.workers || 0));
  const failed = Number(state.failed || 0);
  const tokensUsed = Number(state.tokensUsed || 0);
  const usdSpent = Number(state.usdSpent || 0);
  const tokenCap = Number(limits.tokenCap || 0);
  const usdCap = Number(limits.usdCap || 0);

  const ratio = failed / workers;
  if (ratio >= STOP_LIMITS.failureRatio) {
    reasons.push("切片失败率 " + Math.round(ratio * 100) + "% ≥ " + Math.round(STOP_LIMITS.failureRatio * 100) + "%：问题在切分或环境，不是 brief");
  }
  if (tokenCap > 0) {
    if (tokensUsed >= tokenCap) reasons.push("token 已达上限 " + tokensUsed + "/" + tokenCap);
    else if (tokensUsed >= tokenCap * STOP_LIMITS.warnRatio) {
      warnings.push("token 已用 " + tokensUsed + "/" + tokenCap + "（已过 " + Math.round(STOP_LIMITS.warnRatio * 100) + "%）");
    }
  }
  if (usdCap > 0 && usdSpent >= usdCap) {
    reasons.push("费用已达上限 " + usdCap + " 美元");
  }
  return { stop: reasons.length > 0, reasons, warnings };
}

export function renderMarkdown(contract) {
  const lines = [CONTRACT_MARKER, "", "# 任务契约：" + contract.taskId, ""];
  if (contract.requirement) lines.push("## 需求原文", "", contract.requirement.trim(), "");
  lines.push("## 切片", "", "| 切片 | 路径 | 验收命令 | diff 预算 | 依赖 |", "| --- | --- | --- | --- | --- |");
  for (const slice of contract.slices) {
    lines.push(
      "| " + slice.id + " | " + slice.paths.join("<br>") + " | " + (slice.verify.join("<br>") || "缺") + " | " +
        slice.diffLines + " | " + (slice.dependsOn.join(", ") || "—") + " |",
    );
  }
  lines.push("");
  lines.push("## 合流顺序", "");
  for (const slice of planMergeOrder(contract.slices)) lines.push("- " + slice.id);
  lines.push("");
  if (contract.assumptions.length > 0) {
    lines.push("## 假设", "", "| 类型 | 内容 | 验证方式 |", "| --- | --- | --- |");
    for (const item of contract.assumptions) {
      lines.push("| " + item.kind + " | " + item.text.replace(/\|/g, "/") + " | " + (item.verifiedBy || "—") + " |");
    }
    lines.push("");
  }
  lines.push("## 合流", "", "integration 分支：" + contract.integrationBranch, "");
  if (contract.notes.trim()) lines.push("## 备注", "", contract.notes.trim(), "");
  return lines.join("\n");
}

export function resolveContractPath(target) {
  if (!target) return path.join(CONTRACT_DIR, CONTRACT_JSON);
  return target;
}

export const EXAMPLE_CONTRACT = {
  version: CONTRACT_VERSION,
  taskId: "demo-20250101",
  requirement: "把需求原文贴在这里：写清验收标准，不要写实现方案。",
  slices: [
    {
      id: "w1",
      owner: "w1",
      paths: ["lib/render/"],
      verify: ["npm run verify -- --changed"],
      brief: "自包含的派活说明：改哪些文件、验收标准、不许越界。不要提别的切片。",
      diffLines: 300,
      dependsOn: [],
    },
    {
      id: "w2",
      owner: "w2",
      paths: ["components/preview/"],
      verify: ["npm run verify -- --changed"],
      brief: "同上，另一块互不重叠的区域。",
      diffLines: 300,
      dependsOn: [],
    },
  ],
  assumptions: [{ kind: "verifiable", text: "预览组件已有现成的 props 契约", verifiedBy: "grep props components/preview/" }],
  budget: { ...DEFAULT_BUDGET, tokenCap: 120000, usdCap: 6 },
  stop: { workers: 2, failed: 0, tokensUsed: 0, usdSpent: 0 },
};

function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter((item) => item.startsWith("--")));
  const positional = argv.filter((item) => !item.startsWith("--"));
  const command = positional[0] && !positional[0].endsWith(".json") ? positional[0] : "validate";
  const target = command === "validate" ? positional[0] && positional[0].endsWith(".json") ? positional[0] : positional[1] : positional[1];

  if (flags.has("--example") || command === "example") {
    console.log(JSON.stringify(EXAMPLE_CONTRACT, null, 2));
    return 0;
  }

  const contractPath = resolveContractPath(target);
  if (!existsSync(contractPath)) {
    console.log("task-contract: 找不到 " + contractPath + "（用 --example 看格式）");
    return flags.has("--require") ? 1 : 0;
  }

  let contract;
  try {
    contract = parseContract(readFileSync(contractPath, "utf8"), contractPath);
  } catch (error) {
    console.log("✗ " + error.message);
    return 1;
  }

  const result = checkContract(contract);
  const stop = evaluateStop(contract.stop, contract.budget);
  console.log("task-contract: " + contract.taskId + " · " + contract.slices.length + " 个切片 · " + contract.assumptions.length + " 条假设");

  for (const warning of result.warnings) console.log("  ! " + warning.message);
  for (const error of result.errors) console.log("  ✗ [" + error.code + "] " + error.message);
  for (const warning of stop.warnings) console.log("  ! " + warning);
  for (const reason of stop.reasons) console.log("  ✗ [STOP] " + reason);

  if (flags.has("--write-md")) {
    const mdPath = path.join(path.dirname(contractPath), CONTRACT_MD);
    mkdirSync(path.dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, renderMarkdown(contract), "utf8");
    console.log("  已生成 " + mdPath + "（由 JSON 单向生成，勿手改）");
  }

  if (!result.ok || stop.stop) {
    console.log("  → 不许 spawn：先修上面的问题");
    return 1;
  }
  console.log("  ✓ 契约自洽，可以 spawn");
  return 0;
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) process.exit(main());
