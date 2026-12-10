#!/usr/bin/env node
/**
 * 协作 loop：把「契约 → 各树并行 → 闸门 → 合流 → 集成验证」写成一个可裁决的循环。
 *
 * 它不写业务代码，只负责三件事：
 *   1. 分发：按契约给每个切片造独立工作树（session-worktree 的同一套做法），
 *      把 AGENT_SCOPE / verify 命令 / brief 一起塞进派活清单；
 *   2. 闸门：在切片自己的树里跑 slice.verify —— 因为那棵树只有它的改动，
 *      verify --precommit 的输入天然等于它的工作，不再被别人的在途改动污染；
 *   3. 裁决：decideNext 只看状态给出下一步动作，不让「总工觉得还行」参与判断。
 *
 * 六个阶段（也是 next 的取值）：
 *   dispatch → 建树派活       await-commit → 等 worker 提交
 *   gate     → 逐片跑闸门      needs-fix    → 打回重做
 *   merge    → 按拓扑序合流    verify-integration → 集成分支上跑全量
 *   complete / stalled
 *
 * 用法：
 *   node scripts/collab-loop.mjs plan   <contract.json>      # 建树 + 打印派活清单
 *   node scripts/collab-loop.mjs status <contract.json>      # 现场探测 + 裁决
 *   node scripts/collab-loop.mjs gate   <contract.json> [slice]
 *   node scripts/collab-loop.mjs merge  <contract.json> [--dry]
 *
 * 状态写在主仓 .pi/tasks/<taskId>/state.json（.pi/* 已被 gitignore，不进任何工作树）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CONTRACT_DIR, checkContract, parseContract, resolveContractPath } from "./task-contract.mjs";
import { mergeIntoIntegration, sliceBranch } from "./task-merge.mjs";
import { git, repoRootOf, worktreeDir } from "./session-worktree.mjs";

/** 失败率熔断沿用契约里的口径：区分不了「不够努力」和「契约写错了」，只看比例。 */
export const DEFAULT_FAILURE_RATIO = 0.5;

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
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
  return file;
}

/** 派活清单：每个切片一条，worker 拿到就能直接开工，不需要读主仓。 */
export function dispatchEntries(repoRoot, contract) {
  return contract.slices.map((slice) => ({
    id: slice.id,
    dir: worktreeDir(repoRoot, slice.id),
    branch: sliceBranch(contract, slice),
    buildTag: slice.id,
    scope: slice.paths.join(","),
    verify: slice.verify.length ? slice.verify : ["npm run verify -- --precommit"],
    brief: slice.brief,
    diffLines: slice.diffLines,
  }));
}

/**
 * 裁决：只回答「下一步做什么」，不猜是谁的错。
 *
 * 顺序不能换：先熔断（stalled），再分发，再等提交，再闸门，最后合流 ——
 * 否则「有切片没建树」会被「全部 gate 通过」误判成可以合并（空集合永远满足 all）。
 */
export function decideNext(input) {
  const slices = input.slices ?? [];
  const ratio = Number.isFinite(input.failureRatio) ? input.failureRatio : DEFAULT_FAILURE_RATIO;
  if (!slices.length) return { action: "stalled", ids: [], reason: "契约里没有切片：先补契约，不是先派活" };
  const failed = slices.filter((s) => s.failures > 0);
  if (slices.length && failed.length / slices.length >= ratio) {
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
  for (const entry of dispatchEntries(repoRoot, contract)) {
    if (!existsSync(entry.dir) && !options.dry) {
      const added = git(repoRoot, ["worktree", "add", "-b", entry.branch, entry.dir, options.base || "HEAD"]);
      if (!added.ok) { console.error("✗ " + entry.id + " 建树失败：" + (added.stderr || added.stdout)); continue; }
      if (process.platform === "win32") spawnSync("cmd", ["/c", "mklink", "/J", path.join(entry.dir, "node_modules"), path.join(repoRoot, "node_modules")], { stdio: "ignore" });
    }
    state.slices[entry.id] = { ...(state.slices[entry.id] ?? {}), dir: entry.dir, branch: entry.branch, base: options.base || "HEAD", seat: entry.id };
  }
  saveState(repoRoot, state);
  console.log("派活清单（每条可直接贴给一个 worker）：");
  for (const entry of dispatchEntries(repoRoot, contract)) {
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

function status(repoRoot, contract) {
  const state = loadState(repoRoot, contract);
  const entries = dispatchEntries(repoRoot, contract);
  const probed = entries.map((entry) => probe(repoRoot, entry, state.slices[entry.id]));
  for (const row of probed) {
    const bits = [row.hasWorktree ? "树在" : "无树", row.dirty ? "未提交" : "干净", row.commits + " 提交", row.gateRan ? (row.gateOk ? "闸门过" : "闸门红") : "未验"];
    console.log("  " + row.id.padEnd(12) + bits.join(" · "));
  }
  const next = decideNext({ slices: probed, mergedAt: state.mergedAt, integratedAt: state.integratedAt, failureRatio: contract.stop?.failureRatio });
  console.log("");
  console.log("下一步：" + next.action + "  " + (next.ids.length ? "[" + next.ids.join(", ") + "]  " : "") + next.reason);
  console.log(JSON.stringify(next));
  return next.action === "stalled" ? 1 : 0;
}

function gate(repoRoot, contract, onlyId) {
  const state = loadState(repoRoot, contract);
  const targets = dispatchEntries(repoRoot, contract).filter((entry) => !onlyId || entry.id === onlyId);
  if (!targets.length) { console.error("没有匹配的切片：" + onlyId); return 1; }
  let allOk = true;
  for (const entry of targets) {
    if (!existsSync(entry.dir)) { console.error("✗ " + entry.id + " 还没建树，先跑 plan"); allOk = false; continue; }
    const dirty = git(entry.dir, ["status", "--porcelain", "-uall"]).stdout.split("\n").filter(Boolean).length > 0;
    if (dirty) { console.error("✗ " + entry.id + " 有未提交改动：闸门必须验在提交上"); allOk = false; continue; }
    let ok = true;
    for (const command of entry.verify) {
      process.stdout.write("  " + entry.id + " → " + command + " … ");
      const result = spawnSync(command, { cwd: entry.dir, shell: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { ...process.env, AGENT_SCOPE: entry.scope, PIFORGE_BUILD_TAG: entry.buildTag } });
      const passed = result.status === 0;
      console.log(passed ? "通过" : "失败");
      if (!passed) {
        ok = false;
        const tail = String(result.stdout || "").trim().split("\n").slice(-12).join("\n");
        if (tail) console.log(tail);
        break;
      }
    }
    const previous = state.slices[entry.id] ?? {};
    state.slices[entry.id] = { ...previous, gate: { ok, at: Date.now(), cmd: entry.verify.join(" && ") }, failures: ok ? 0 : Number(previous.failures ?? 0) + 1 };
    allOk = allOk && ok;
  }
  saveState(repoRoot, state);
  return allOk ? 0 : 1;
}

function merge(repoRoot, contract, options) {
  const state = loadState(repoRoot, contract);
  const result = mergeIntoIntegration({ repoRoot, contract, dryRun: options.dry });
  console.log(JSON.stringify(result, null, 2));
  if (result.ok && !options.dry) {
    state.mergedAt = Date.now();
    saveState(repoRoot, state);
  }
  return result.ok ? 0 : 1;
}

function main() {
  const argv = process.argv.slice(2);
  const positional = argv.filter((item) => !item.startsWith("--"));
  const flags = new Set(argv.filter((item) => item.startsWith("--")));
  const command = positional[0] || "status";
  const target = positional[1];
  const contractPath = resolveContractPath(target);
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
  const baseAt = argv.indexOf("--base");
  const options = { dry: flags.has("--dry"), base: baseAt >= 0 ? argv[baseAt + 1] : "HEAD" };
  if (command === "plan") return plan(repoRoot, contract, options);
  if (command === "status") return status(repoRoot, contract);
  if (command === "gate") return gate(repoRoot, contract, positional[2]);
  if (command === "merge") return merge(repoRoot, contract, options);
  console.error("未知命令：" + command + "（plan | status | gate | merge）");
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
