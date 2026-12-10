#!/usr/bin/env node
/**
 * ⚠️ 状态：实验性，未接入任何真实流程（2026-12 审计）。
 *
 * 审计事实：
 *   - 本仓库 .pi/tasks/ 为空、.pi/project.json 不存在 —— 本文件和 agent-host 的 loop_run
 *     都**没有真实使用记录**；
 *   - 真正在跑的并行机制是 orchestrator（~/.pi/orchestrator-worktrees 里 49 棵树）；
 *   - 本文件 671 行里的 plan/gate/merge/verify 与 agent-host/loop-* 是同一批能力的影子实现。
 *
 * 所以：**要自动跑完一个项目，用 loop_run**（agent-host 里那套：决策、预算、熔断、审批、
 * 崩溃恢复都在）。这个文件只在两种场合值得用：
 *   1. 出了问题要逐片排查（gate --retry-failed / status --json）；
 *   2. 契约切错了要重切（replan，agent-host 里没有对应能力）。
 * 不要让两个驱动同时跑：loop-driver 是 .pi/project.json 的唯一写者且不可重入。
 *
 * 协作 loop：把「契约 → 各树并行 → 闸门 → 合流 → 集成验证 → 收尾」写成一个可裁决的循环。
 *
 * 它不写业务代码，只负责四件事：
 *   1. 分发：按契约给每个切片造独立工作树，把 AGENT_SCOPE / verify 命令 / brief 一起塞进派活清单；
 *   2. 闸门：在切片自己的树里跑 slice.verify —— 那棵树只有它的改动，verify 的输入天然干净；
 *   3. 合流：按拓扑序合进 integration/<taskId>（冲突 = 规划错误，不解冲突）；
 *   4. 集成验证：在 integration 分支上跑全量，过了才允许交人。
 *
 * 七个阶段（也是 status 输出的 action）：
 *   dispatch → 建树派活       await-commit → 等 worker 提交
 *   gate     → 逐片跑闸门      needs-fix    → 打回重做
 *   merge    → 按拓扑序合流    verify-integration → 集成分支跑全量
 *   complete / stalled
 *
 * 用法：
 *   node scripts/collab-loop.mjs plan    <contract.json>          # 建树 + 派活清单
 *   node scripts/collab-loop.mjs status  <contract.json>          # 现场探测 + 裁决
 *   node scripts/collab-loop.mjs gate    <contract.json> [slice] [--parallel N]
 *   node scripts/collab-loop.mjs merge   <contract.json> [--dry]
 *   node scripts/collab-loop.mjs verify  <contract.json> [--cmd "<命令>"]
 *   node scripts/collab-loop.mjs cleanup <contract.json> [--force]
 *
 * 并发闸门的默认是 1（串行）。理由不是保守：verify 里带 tsc，本仓的堆上限是
 * PIFORGE_HEAP_MB（默认 6144），开 4 个并发 tsc 会真的 OOM。要快就显式 --parallel。
 *
 * 状态写在主仓 .pi/tasks/<taskId>/state.json（.pi/* 已被 gitignore，不进任何工作树）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CONTRACT_DIR, checkContract, normalizePath, parseContract, resolveContractPath } from "./task-contract.mjs";
import { branchExists, currentBranch, git, isClean, mergeIntoIntegration, sliceBranch } from "./task-merge.mjs";
import { cleanupVerdict, forceRemoveDir, repoRootOf } from "./session-worktree.mjs";

/** 失败率熔断沿用契约里的口径：区分不了「不够努力」和「契约写错了」，只看比例。 */
export const DEFAULT_FAILURE_RATIO = 0.5;

/**
 * 单片重试上限。到了就停 —— 重派同一个契约只会重复同一个错。
 *
 * 和 DEFAULT_FAILURE_RATIO 分工：这一条管「一片反复红」，那一条管「大面积同时红」。
 * 只有失败率没有重试上限时，2 片的契约只要红 1 片就立刻熔断，--retry-failed 永远用不上。
 */
export const RETRY_LIMIT = 3;

/** 集成验证的兜底命令：契约没写 integrationVerify 时用它，而不是「什么都不验」。 */
export const DEFAULT_INTEGRATION_VERIFY = "npm run verify -- --precommit";

export function statePath(repoRoot, taskId) {
  return path.join(repoRoot, CONTRACT_DIR, taskId, "state.json");
}

export function loadState(repoRoot, contract) {
  const file = statePath(repoRoot, contract.taskId);
  const empty = { taskId: contract.taskId, createdAt: 0, mergedAt: 0, integratedAt: 0, slices: {} };
  if (!existsSync(file)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return { ...empty, ...parsed, slices: { ...(parsed?.slices ?? {}) } };
  } catch {
    return empty;
  }
}

export function saveState(repoRoot, state) {
  const file = statePath(repoRoot, state.taskId);
  mkdirSync(path.dirname(file), { recursive: true });
  // 原子写：先写 .tmp 再 rename。中途被打断时宁可保留上一份，也不要留半截 JSON ——
  // loadState 解析失败会静默落到空 state，那会被读成「所有树都没建」，然后重复派活。
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify({ schema: 1, ...state }, null, 2) + "\n");
  renameSync(tmp, file);
  return file;
}

/**
 * 切片工作树目录：必须带 taskId。
 *
 * 只用 slice.id 会撞车：两个任务各有一个 w1，就会指向同一个 ../PiForge-w1，
 * 第二个 git worktree add 直接失败，更糟的是 state 会指向别人的树（闸门验错东西）。
 */
export function sliceWorktreeDir(repoRoot, taskId, sliceId) {
  const root = path.resolve(repoRoot);
  return path.join(path.dirname(root), path.basename(root) + "-" + taskId + "-" + sliceId);
}

/**
 * 冲突归因：把合并冲突的文件映射回「哪个切片声明过它」。
 *
 * 冲突 = 声明与实际改动不符 = 切分错误，所以输出是给「重切契约」用的，
 * 不是给人手工解冲突用的。没有切片声明过的文件单独标出来 —— 那是漏声明。
 */
export function attributeConflicts(contract, conflicts) {
  const rows = [];
  for (const item of conflicts ?? []) {
    for (const file of item.files ?? []) {
      const hit = contract.slices.find((slice) => slice.paths.some((p) => file === p || file.startsWith(p + "/")));
      rows.push({ id: item.id, file, owner: hit ? hit.id : "" });
    }
  }
  return rows;
}

/** 派活清单：每个切片一条，worker 拿到就能直接开工，不需要读主仓。 */
export function dispatchEntries(repoRoot, contract) {
  return contract.slices.map((slice) => ({
    id: slice.id,
    dir: sliceWorktreeDir(repoRoot, contract.taskId, slice.id),
    branch: sliceBranch(contract, slice),
    buildTag: slice.id,
    scope: slice.paths.join(","),
    verify: slice.verify.length ? slice.verify : ["npm run verify -- --precommit"],
    brief: slice.brief,
    diffLines: slice.diffLines,
  }));
}

/**
 * 集成验证命令：CLI 覆盖 > 契约里的 integrationVerify > 兜底。
 *
 * 不读 slice.verify —— 那验的是「切片自己那棵树」，集成要验的是「合起来之后」。
 * 两者混用会让「每片都绿」被误当成「合起来也绿」，而那正是冲突/接口错位的窗口。
 */
export function integrationCommands(contract, override) {
  if (override) return [String(override).trim()].filter(Boolean);
  const own = Array.isArray(contract?.integrationVerify) ? contract.integrationVerify : [];
  return own.length ? own : [DEFAULT_INTEGRATION_VERIFY];
}

/**
 * 裁决：只回答「下一步做什么」，不猜是谁的错。
 *
 * 顺序不能换：先熔断（stalled），再分发，再等提交，再闸门，最后合流 ——
 * 否则「有切片没建树」会被「全部 gate 通过」误判成可以合并（空集合永远满足 all）。
 */
export function decideNext(input) {
  /* 契约已被证明切错了（合流冲突）时，先改契约：在这里重派只会重复撞同一面墙。 */
  if (input.replanNeeded) {
    return { action: "needs-replan", ids: input.replanIds ?? [], reason: "合流冲突 = 路径所有权切错了：按冲突归因重切契约，不要手工解冲突" };
  }
  const slices = input.slices ?? [];
  const ratio = Number.isFinite(input.failureRatio) ? input.failureRatio : DEFAULT_FAILURE_RATIO;
  if (!slices.length) return { action: "stalled", ids: [], reason: "契约里没有切片：先补契约，不是先派活" };
  const exhausted = slices.filter((s) => Number(s.failures ?? 0) >= RETRY_LIMIT);
  if (exhausted.length) {
    return { action: "stalled", ids: exhausted.map((s) => s.id), reason: "这些切片已重试 " + RETRY_LIMIT + " 次仍失败：重派同一契约只会重复同一个错" };
  }
  const failed = slices.filter((s) => s.failures > 0);
  /* 单片红不是熔断信号，是 --retry-failed 的场合；两片以上同时红才说明契约/环境有问题。 */
  if (failed.length >= 2 && failed.length / slices.length >= ratio) {
    return { action: "stalled", ids: failed.map((s) => s.id), reason: "失败率 " + failed.length + "/" + slices.length + " 达到熔断线，重派同一契约只会重复同一个错" };
  }
  const noTree = slices.filter((s) => !s.hasWorktree);
  if (noTree.length) return { action: "dispatch", ids: noTree.map((s) => s.id), reason: "这些切片还没有自己的工作树" };
  const dirty = slices.filter((s) => s.dirty);
  if (dirty.length) return { action: "await-commit", ids: dirty.map((s) => s.id), reason: "工作树里还有未提交改动：闸门必须验在提交上，不是验在草稿上" };
  const ungated = slices.filter((s) => s.commits > 0 && !s.gateRan);
  if (ungated.length) return { action: "gate", ids: ungated.map((s) => s.id), reason: "有提交但还没跑过闸门" };
  const broken = slices.filter((s) => s.gateRan && !s.gateOk);
  if (broken.length) return { action: "needs-fix", ids: broken.map((s) => s.id), reason: "闸门红在自己的改动上：打回这个切片，带 feedback 重做" };
  const empty = slices.filter((s) => s.commits === 0);
  if (empty.length) return { action: "await-commit", ids: empty.map((s) => s.id), reason: "建了树但没有提交：worker 还没交东西" };
  if (!input.mergedAt) return { action: "merge", ids: slices.map((s) => s.id), reason: "全部切片闸门通过，按拓扑序合流" };
  if (!input.integratedAt) return { action: "verify-integration", ids: [], reason: "已合流：在 integration 分支上跑全量，再决定交不交人" };
  return { action: "complete", ids: [], reason: "集成验证通过：可以交人复核" };
}

/**
 * 状态报告：给机器看的那一份。
 *
 * 字段必须稳定 —— 编排器/面板要解析它，所以这里不放 Date.now、不放绝对路径、
 * 不放「看情况」的字段。人对同一份数据另走人类可读分支，两边不各算一遍。
 */
export function buildStatusReport({ contract, slices, state }) {
  const next = decideNext({
    slices,
    mergedAt: state.mergedAt,
    integratedAt: state.integratedAt,
    failureRatio: contract.stop?.failureRatio,
    replanNeeded: Boolean(state.replanNeeded),
    replanIds: (state.replanNeeded?.conflicts ?? []).map((row) => row.id),
  });
  return {
    schema: 1,
    taskId: contract.taskId,
    integrationBranch: contract.integrationBranch,
    slices,
    mergedAt: state.mergedAt ?? 0,
    integratedAt: state.integratedAt ?? 0,
    replanNeeded: state.replanNeeded ?? null,
    next,
  };
}

/** 闸门选片：显式切片优先，其次 --retry-failed（只跑上次被判红的），否则全量。 */
export function selectGateTargets(entries, { onlyId, retryFailed, slices } = {}) {
  if (onlyId) return entries.filter((entry) => entry.id === onlyId);
  if (retryFailed) return entries.filter((entry) => slices?.[entry.id]?.gate?.ok === false);
  return entries;
}

/**
 * 重切建议：把「冲突归因」变成「契约该怎么改」。
 *
 * 冲突不是技术问题，是切片边界画错了。所以输出要能直接照着改 contract.json 的
 * paths —— 只说「w2 改了 w1 的文件」等于让人自己推结论。
 */
export function suggestReplan(contract, rows) {
  const out = [];
  for (const row of rows ?? []) {
    const claimants = contract.slices.filter((slice) => slice.paths.some((p) => row.file === p || row.file.startsWith(p + "/")));
    const self = claimants.find((slice) => slice.id === row.id);
    if (!claimants.length) {
      out.push({ kind: "declare-missing", file: row.file, from: "", to: row.id, text: "把 " + row.file + " 加进切片 " + row.id + " 的 paths：现在没有任何切片声明过它" });
      continue;
    }
    if (self && claimants.length > 1) {
      const other = claimants.find((slice) => slice.id !== row.id);
      out.push({ kind: "split-file", file: row.file, from: other.id, to: row.id, text: row.file + " 被 " + other.id + " 与 " + row.id + " 同时声明：契约本身漂移了，要么把它切成两个文件，要么只留一个声明者" });
      continue;
    }
    if (!self) {
      const owner = claimants[0];
      out.push({ kind: "move-ownership", file: row.file, from: owner.id, to: row.id, text: "把 " + row.file + " 的声明从 " + owner.id + " 挪给 " + row.id + "（实际改它的是 " + row.id + "）；或者让 " + row.id + " 撤回越界改动" });
      continue;
    }
    out.push({ kind: "self-conflict", file: row.file, from: row.id, to: row.id, text: row.file + " 的声明者自己就改了它，冲突来自另一侧分支的未声明改动：给另一侧补声明，或先在集成分支上落一次" });
  }
  return out;
}

/**
 * 重切契约：把冲突归因变成对 contract.json 的增删，能机械化的才动。
 *
 * 为什么不是「一个开关全自动」：path 是**前缀声明**，表达不了「lib/render 里除了
 * table.ts 以外」。所以只有两种情况能安全写回：
 *   - 没有任何切片声明过这个文件 → 给实际改它的切片补声明；
 *   - 声明恰好精确到文件 → 从原声明者移除、给实际改它的切片加上。
 * 其余（祖先目录声明、两片都声明、另一侧未声明）一律进 manual，由人决定怎么拆。
 *
 * 输入是**原始 JSON**（不是 parseContract 的结果）：parseContract 会丢掉未知字段，
 * 用它写回等于悄悄删掉别人在契约里留的东西。
 */
export function replanContract(raw, rows) {
  const next = JSON.parse(JSON.stringify(raw ?? {}));
  const slices = Array.isArray(next.slices) ? next.slices : [];
  const pathsOf = (slice) => (Array.isArray(slice.paths) ? slice.paths.map(normalizePath).filter(Boolean) : []);
  const edits = new Map();
  const manual = [];
  const editOf = (sliceId) => {
    const found = edits.get(sliceId) ?? { sliceId, add: [], remove: [] };
    edits.set(sliceId, found);
    return found;
  };
  const push = (sliceId, add, remove) => {
    const edit = editOf(sliceId);
    for (const file of add) if (!edit.add.includes(file)) edit.add.push(file);
    for (const file of remove) if (!edit.remove.includes(file)) edit.remove.push(file);
  };

  for (const row of rows ?? []) {
    const claimants = slices.filter((slice) => pathsOf(slice).some((p) => row.file === p || row.file.startsWith(p + "/")));
    const self = claimants.find((slice) => slice.id === row.id);
    if (!claimants.length) { push(row.id, [row.file], []); continue; }
    if (self && claimants.length > 1) {
      manual.push({ file: row.file, kind: "split-file", reason: claimants.map((slice) => slice.id).join(" 与 ") + " 都声明了它：契约本身漂移了，要么拆文件，要么删掉一个声明者" });
      continue;
    }
    if (!self) {
      const owner = claimants[0];
      const exact = pathsOf(owner).includes(normalizePath(row.file));
      if (exact) { push(owner.id, [], [row.file]); push(row.id, [row.file], []); continue; }
      manual.push({
        file: row.file,
        kind: "move-ownership",
        reason: owner.id + " 声明的是目录（" + pathsOf(owner).filter((p) => row.file.startsWith(p + "/"))[0] + "）：前缀声明表达不了「这个目录里除它以外」，先把声明细化到文件级再 apply",
      });
      continue;
    }
    manual.push({ file: row.file, kind: "self-conflict", reason: "声明者自己改了它，冲突来自另一侧未声明的改动：给另一侧补声明，或先在集成分支落一次" });
  }

  /* 聚合判据：移除后某切片会变成「没有声明路径」时，整组回退成人工判断。
     契约不允许空 paths（checkContract 的 E_PATHS_EMPTY），自动生成一个必然不成立的
     契约等于把问题推迟到下一次 apply；而且必须连 add 侧一起回退，否则会留下
     「两片都声明同一文件」——那比不改更糟。 */
  const blocked = new Map();
  for (const [id, edit] of [...edits.entries()]) {
    const slice = slices.find((item) => item.id === id);
    const existing = Array.isArray(slice?.paths) ? slice.paths : [];
    const kept = existing.filter((p) => !edit.remove.some((r) => normalizePath(r) === normalizePath(p)));
    if (edit.remove.length && !kept.length) {
      blocked.set(id, edit.remove.map(normalizePath));
      edits.delete(id);
      manual.push({ file: edit.remove.join(", "), kind: "empty-after-move", reason: id + " 移除后没有任何声明路径：契约不允许空 paths，是删掉这个切片还是给它换一份声明，要人来定" });
    }
  }
  if (blocked.size) {
    const blockedFiles = new Set([...blocked.values()].flat());
    for (const [id, edit] of [...edits.entries()]) {
      edit.add = edit.add.filter((file) => !blockedFiles.has(normalizePath(file)));
      if (!edit.add.length && !edit.remove.length) edits.delete(id);
    }
  }

  for (const edit of edits.values()) {
    const slice = slices.find((item) => item.id === edit.sliceId);
    if (!slice) continue;
    const existing = Array.isArray(slice.paths) ? slice.paths : [];
    const kept = existing.filter((p) => !edit.remove.some((r) => normalizePath(r) === normalizePath(p)));
    const added = edit.add.filter((file) => !kept.some((p) => normalizePath(p) === normalizePath(file)));
    slice.paths = [...kept, ...added];
  }
  return { raw: next, edits: [...edits.values()].filter((edit) => edit.add.length || edit.remove.length), manual };
}

/** 限并发跑批：结果按输入顺序返回，异常不中断其它项（由调用方决定怎么算红）。 */
export async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  const width = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
  let cursor = 0;
  const runners = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function runCommand(cwd, command, env) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.stderr?.on("data", (chunk) => { output += String(chunk); });
    child.on("error", (error) => resolve({ ok: false, output: output + "\n" + error.message }));
    child.on("close", (code) => resolve({ ok: code === 0, output }));
  });
}

function tail(text, lines = 12) {
  const rows = String(text || "").trim().split("\n");
  return rows.slice(-lines).join("\n");
}

function probe(repoRoot, entry, stored) {
  const exists = existsSync(entry.dir);
  const dirty = exists ? git(entry.dir, ["status", "--porcelain", "-uall"]).stdout.split("\n").filter(Boolean).length > 0 : false;
  const commits = exists ? Number(git(entry.dir, ["rev-list", "--count", "HEAD ^" + (stored?.base || "HEAD")]).stdout) || 0 : 0;
  return {
    id: entry.id,
    hasWorktree: exists,
    dirty,
    commits: exists ? commits : 0,
    gateRan: Boolean(stored?.gate?.at),
    gateOk: Boolean(stored?.gate?.ok),
    failures: Number(stored?.failures ?? 0),
  };
}

function plan(repoRoot, contract, options) {
  const verdict = checkContract(contract);
  if (verdict.errors.length) {
    for (const error of verdict.errors) console.error("✗ [" + error.code + "] " + error.message);
    console.error("契约不成立 = 切分错了，不是 worker 不行。先改契约（needs-replan）。");
    return 1;
  }
  const state = loadState(repoRoot, contract);
  state.createdAt = state.createdAt || Date.now();
  const entries = dispatchEntries(repoRoot, contract);
  for (const entry of entries) {
    /* 幂等：树已经在就当复用。plan 跑第二次不该报错 —— 重跑是常态（补切片、换 base）。 */
    if (existsSync(entry.dir)) {
      console.log("↺ " + entry.id + " 复用已有工作树：" + entry.dir);
    } else if (!options.dry) {
      const added = git(repoRoot, ["worktree", "add", "-b", entry.branch, entry.dir, options.base || "HEAD"]);
      if (!added.ok) { console.error("✗ " + entry.id + " 建树失败：" + (added.stderr || added.stdout)); continue; }
      if (process.platform === "win32") {
        spawn("cmd", ["/c", "mklink", "/J", path.join(entry.dir, "node_modules"), path.join(repoRoot, "node_modules")], { stdio: "ignore" });
      }
    }
    state.slices[entry.id] = { ...(state.slices[entry.id] ?? {}), dir: entry.dir, branch: entry.branch, base: options.base || "HEAD", seat: entry.id };
  }
  saveState(repoRoot, state);
  console.log("派活清单（每条可直接贴给一个 worker）：");
  for (const entry of entries) {
    console.log("");
    console.log("── " + entry.id + " ──");
    console.log("  cd " + entry.dir);
    console.log("  export PIFORGE_BUILD_TAG=" + entry.buildTag);
    console.log("  export AGENT_SCOPE=\"" + entry.scope + "\"");
    console.log("  分支 " + entry.branch + " · 路径 " + entry.scope + " · 预算 " + entry.diffLines + " 行");
    console.log("  验收 " + entry.verify.join("  &&  "));
    if (entry.brief) console.log("  说明 " + entry.brief);
  }
  return 0;
}

function status(repoRoot, contract, options) {
  const state = loadState(repoRoot, contract);
  const entries = dispatchEntries(repoRoot, contract);
  const probed = entries.map((entry) => probe(repoRoot, entry, state.slices[entry.id]));
  const report = buildStatusReport({ contract, slices: probed, state });
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.next.action === "stalled" ? 1 : 0;
  }
  for (const row of report.slices) {
    const bits = [row.hasWorktree ? "树在" : "无树", row.dirty ? "未提交" : "干净", row.commits + " 提交", row.gateRan ? (row.gateOk ? "闸门过" : "闸门红") : "未验"];
    console.log("  " + row.id.padEnd(12) + bits.join(" · "));
  }
  if (state.replanNeeded) {
    const rows = state.replanNeeded.conflicts ?? [];
    console.log("  ! 上次合流冲突，契约要重切（" + rows.length + " 个文件）：");
    for (const row of rows.slice(0, 8)) console.log("      " + row.file + "  ← 切片 " + row.id + (row.owner ? "" : "（没有切片声明过它：漏声明）"));
    for (const row of (state.replanNeeded.suggestions ?? []).slice(0, 8)) console.log("      [" + row.kind + "] " + row.text);
  }
  const next = report.next;
  console.log("");
  console.log("下一步：" + next.action + "  " + (next.ids.length ? "[" + next.ids.join(", ") + "]  " : "") + next.reason);
  if (next.action === "verify-integration") console.log("  命令：node scripts/collab-loop.mjs verify <contract.json>");
  if (next.action === "merge") console.log("  命令：node scripts/collab-loop.mjs merge <contract.json>");
  if (next.action === "gate" || next.action === "needs-fix") console.log("  命令：node scripts/collab-loop.mjs gate <contract.json> --retry-failed");
  return next.action === "stalled" ? 1 : 0;
}

async function gate(repoRoot, contract, onlyId, options) {
  const state = loadState(repoRoot, contract);
  const entries = selectGateTargets(dispatchEntries(repoRoot, contract), { onlyId, retryFailed: options.retryFailed, slices: state.slices });
  if (!entries.length) {
    /* --retry-failed 空集是好事（没有红片），不是参数错 —— 两者的退出码必须分开。 */
    if (options.retryFailed && !onlyId) { console.log("没有需要重试的切片：上次没有闸门被判红"); return 0; }
    console.error("没有匹配的切片：" + onlyId);
    return 1;
  }
  const ready = [];
  const skipped = [];
  for (const entry of entries) {
    if (!existsSync(entry.dir)) { skipped.push({ entry, reason: "还没建树，先跑 plan" }); continue; }
    const dirty = git(entry.dir, ["status", "--porcelain", "-uall"]).stdout.split("\n").filter(Boolean).length > 0;
    if (dirty) { skipped.push({ entry, reason: "有未提交改动：闸门必须验在提交上" }); continue; }
    ready.push(entry);
  }
  const width = Math.max(1, Number(options.parallel) || 1);
  if (ready.length > 1) console.log("并发闸门：" + ready.length + " 个切片 · 并行度 " + Math.min(width, ready.length));
  const results = await runPool(ready, width, async (entry) => {
    let ok = true;
    let output = "";
    for (const command of entry.verify) {
      const result = await runCommand(entry.dir, command, { AGENT_SCOPE: entry.scope, PIFORGE_BUILD_TAG: entry.buildTag });
      output += "$ " + command + "\n" + tail(result.output) + "\n";
      if (!result.ok) { ok = false; break; }
    }
    return { id: entry.id, ok, output };
  });
  // 成组输出：并发时日志会交错，只有跑完再按切片打印才读得懂。
  let allOk = true;
  for (const row of results) {
    console.log("");
    console.log((row.ok ? "✓ " : "✗ ") + row.id + "  闸门" + (row.ok ? "通过" : "失败"));
    if (!row.ok) console.log(row.output.trim());
    const previous = state.slices[row.id] ?? {};
    const entry = ready.find((item) => item.id === row.id);
    state.slices[row.id] = {
      ...previous,
      gate: { ok: row.ok, at: Date.now(), cmd: (entry?.verify ?? []).join(" && ") },
      failures: row.ok ? 0 : Number(previous.failures ?? 0) + 1,
    };
    allOk = allOk && row.ok;
  }
  for (const item of skipped) {
    console.log("");
    console.log("— " + item.entry.id + "  跳过：" + item.reason);
    allOk = false;
  }
  saveState(repoRoot, state);
  return allOk ? 0 : 1;
}

function merge(repoRoot, contract, options) {
  const state = loadState(repoRoot, contract);
  const result = mergeIntoIntegration({ repoRoot, contract, dryRun: options.dry });
  console.log(JSON.stringify(result, null, 2));
  if (!options.dry && result.status === "needs-replan") {
    const rows = attributeConflicts(contract, result.conflicted);
    const suggestions = suggestReplan(contract, rows);
    state.replanNeeded = { at: Date.now(), conflicts: rows, suggestions };
    console.log("冲突归因（按它改契约重切，不要手工解冲突）：");
    for (const row of rows) console.log("  " + row.file + "  ← 切片 " + row.id + (row.owner ? "" : "（没有切片声明过它）"));
    console.log("重切建议（照着改 contract.json 的 paths）：");
    for (const row of suggestions) console.log("  [" + row.kind + "] " + row.text);
    saveState(repoRoot, state);
    return 1;
  }
  if (result.ok && !options.dry) {
    state.mergedAt = Date.now();
    delete state.replanNeeded;
    saveState(repoRoot, state);
  }
  return result.ok ? 0 : 1;
}

/**
 * 集成验证：切到 integration 分支跑 integrationCommands。
 *
 * 三条纪律：
 *   - 主仓必须干净才能切分支，否则会把别人的在途改动带进集成验证（假绿）；
 *   - 成功切回原分支，失败**留在** integration —— 人要顺着分支看现场，不该让脚本替他切走；
 *   - 只认「全绿」为通过：任一命令非零就记失败，不写 integratedAt。
 */
async function verify(repoRoot, contract, options) {
  const state = loadState(repoRoot, contract);
  if (!state.mergedAt) { console.error("还没合流：先跑 merge，不要直接验集成（会验一棵没有集成分支的主仓）"); return 1; }
  const branch = contract.integrationBranch;
  if (!branchExists(repoRoot, branch)) { console.error("找不到集成分支：" + branch); return 1; }
  if (!isClean(repoRoot)) { console.error("主仓不干净：集成验证必须从干净状态开始，否则验的是别人的在途改动"); return 1; }
  const before = currentBranch(repoRoot);
  const switched = git(repoRoot, ["switch", branch]);
  if (!switched.ok) { console.error("切不到 " + branch + "：" + (switched.stderr || switched.stdout)); return 1; }
  const commands = integrationCommands(contract, options.cmd);
  console.log("集成验证 · 分支 " + branch + " · " + commands.length + " 条命令");
  let ok = true;
  for (const command of commands) {
    process.stdout.write("  " + command + " … ");
    const result = await runCommand(repoRoot, command);
    console.log(result.ok ? "通过" : "失败");
    if (!result.ok) {
      ok = false;
      console.log(tail(result.output, 20));
      break;
    }
  }
  if (ok) {
    state.integratedAt = Date.now();
    saveState(repoRoot, state);
    if (before && before !== branch) git(repoRoot, ["switch", before]);
    console.log("✓ 集成验证通过，已切回 " + before + "；下一步 status 应为 complete");
    return 0;
  }
  console.log("✗ 集成验证失败，已留在 " + branch + "（现场留给你看，不替你切走）");
  return 1;
}

/**
 * 重切契约：默认只预览，--apply 才写回。
 *
 * 全有或全无：只要还有一处 manual，就整份拒绝写回 —— 半自动改过的契约最危险，
 * 人会以为「冲突已经处理完了」，然后拿着一个更偏的契约重跑一轮。
 */
function replan(repoRoot, contract, contractPath, options) {
  const state = loadState(repoRoot, contract);
  const rows = state.replanNeeded?.conflicts ?? [];
  if (!rows.length) {
    console.error("没有待重切的冲突：先跑 merge，冲突归因会写进 state.replanNeeded");
    return 1;
  }
  const raw = JSON.parse(readFileSync(contractPath, "utf8"));
  const result = replanContract(raw, rows);
  if (!result.edits.length && !result.manual.length) { console.log("没有可改的路径：冲突文件与声明完全对不上"); return 1; }
  console.log((options.apply ? "" : "[预览] ") + "将改动 " + result.edits.length + " 个切片：");
  for (const edit of result.edits) {
    const bits = [];
    if (edit.add.length) bits.push("+" + edit.add.join(" +"));
    if (edit.remove.length) bits.push("-" + edit.remove.join(" -"));
    console.log("  " + edit.sliceId.padEnd(10) + bits.join("  "));
  }
  if (result.manual.length) {
    console.log("");
    console.log("以下 " + result.manual.length + " 处需要人改（paths 是前缀声明，机器切不准）：");
    for (const row of result.manual) console.log("  " + row.file + "  [" + row.kind + "] " + row.reason);
  }
  if (!options.apply) {
    console.log("");
    console.log(result.manual.length ? "先处理上面这些，再 --apply" : "确认无误后加 --apply 写回契约");
    return result.manual.length ? 1 : 0;
  }
  if (result.manual.length) { console.error("还有 " + result.manual.length + " 处待人工判断，整份拒绝写回（半自动改契约比不改更危险）"); return 1; }
  const nextContract = parseContract(JSON.stringify(result.raw), contractPath);
  const verdict = checkContract(nextContract);
  if (verdict.errors.length) {
    for (const error of verdict.errors) console.error("✗ [" + error.code + "] " + error.message);
    console.error("改完的契约不成立，未写回");
    return 1;
  }
  writeFileSync(contractPath + ".bak", readFileSync(contractPath, "utf8"));
  writeFileSync(contractPath, JSON.stringify(result.raw, null, 2) + "\n");
  delete state.replanNeeded;
  saveState(repoRoot, state);
  console.log("");
  console.log("✓ 已写回 " + contractPath + "（备份 .bak）；下一步：node scripts/collab-loop.mjs plan <contract.json>");
  return 0;
}

/** 收尾：逐片回收工作树与分支。脏树默认拒绝，--force 才丢。 */
function cleanup(repoRoot, contract, options) {
  const state = loadState(repoRoot, contract);
  let failed = 0;
  for (const entry of dispatchEntries(repoRoot, contract)) {
    if (!existsSync(entry.dir)) { console.log("— " + entry.id + "  已经没有工作树"); continue; }
    const dirty = git(entry.dir, ["status", "--porcelain", "-uall"]).stdout.split("\n").filter(Boolean).length > 0;
    if (dirty && !options.force) {
      console.log("✗ " + entry.id + "  工作树不干净，先提交或确认丢弃（--force）");
      failed += 1;
      continue;
    }
    const removed = git(repoRoot, ["worktree", "remove", "--force", entry.dir]);
    /* 不认 git 的退出码，认磁盘：junction 会让它「成功」地把目录留在原地。 */
    const stillExists = existsSync(entry.dir) ? !forceRemoveDir(entry.dir) : false;
    const verdict = cleanupVerdict({ removed: removed.ok, stillExists });
    if (!verdict.ok) { console.log("✗ " + entry.id + "  " + verdict.reason); failed += 1; continue; }
    if (branchExists(repoRoot, entry.branch)) git(repoRoot, ["branch", "-D", entry.branch]);
    delete state.slices[entry.id];
    console.log("✓ " + entry.id + "  已回收（" + entry.dir + " + 分支 " + entry.branch + "）");
  }
  delete state.replanNeeded;
  git(repoRoot, ["worktree", "prune"]);
  saveState(repoRoot, state);
  return failed ? 1 : 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const positional = argv.filter((item) => !item.startsWith("--"));
  const flags = new Set(argv.filter((item) => item.startsWith("--")));
  const valueOf = (name) => {
    const at = argv.indexOf("--" + name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const command = positional[0] || "status";
  const contractPath = resolveContractPath(positional[1]);
  if (!existsSync(contractPath)) { console.error("找不到契约：" + contractPath); return 1; }
  let contract;
  try {
    contract = parseContract(readFileSync(contractPath, "utf8"), contractPath);
  } catch (error) {
    console.error("✗ " + error.message);
    return 1;
  }
  const repoRoot = repoRootOf(process.cwd());
  if (!repoRoot) { console.error("不在 git 仓库里"); return 1; }
  const options = {
    dry: flags.has("--dry"),
    force: flags.has("--force"),
    base: valueOf("base") || "HEAD",
    parallel: Number(valueOf("parallel") ?? 1) || 1,
    cmd: valueOf("cmd"),
    retryFailed: flags.has("--retry-failed"),
    apply: flags.has("--apply"),
    json: flags.has("--json"),
  };
  if (command === "plan") return plan(repoRoot, contract, options);
  if (command === "status") return status(repoRoot, contract, options);
  if (command === "gate") return gate(repoRoot, contract, positional[2], options);
  if (command === "merge") return merge(repoRoot, contract, options);
  if (command === "verify") return verify(repoRoot, contract, options);
  if (command === "cleanup") return cleanup(repoRoot, contract, options);
  if (command === "replan") return replan(repoRoot, contract, contractPath, options);
  console.error("未知命令：" + command + "（plan | status | gate | merge | verify | replan | cleanup）");
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => { process.exitCode = code; });
}
