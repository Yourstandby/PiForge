/**
 * 契约重切：loop 停下来之后，人认定「切片边界画错了」时的三个纯函数。
 *
 * 来源：scripts/collab-loop.mjs 里唯一不可替代的部分（其余 plan/gate/merge/verify 与
 * loop-driver 重复，已删除）。搬进来的理由只有一条：loop_run 死在合流冲突上之后，
 * 没有任何入口能回答「契约该怎么改」。
 *
 * 三条判据（都来自真实踩过的坑）：
 *   1. 只机械化能切准的。path 是**前缀声明**，表达不了「lib/render 里除了 table.ts
 *      以外」，所以祖先目录声明、两片都声明、另一侧未声明一律进 manual。
 *   2. 移除后某切片会变成「没有声明路径」时整组回退成人工：契约不允许空 paths，
 *      自动生成一个必然不成立的契约只是把问题推到下一次；而且必须连 add 侧一起回退，
 *      否则留下「两片都声明同一文件」，比不改更糟。
 *   3. 输入是**原始 JSON** 而不是 parseContract 的结果：后者会丢未知字段，
 *      用它写回等于悄悄删掉别人在契约里留的东西。
 */
import { normalizePath } from "./task-contract-gate.ts";

/** 冲突归因的一行：文件被谁改了、谁声明过它。owner 为空 = 没人声明。 */
export interface ConflictRow {
  id: string;
  file: string;
  owner?: string;
}

export type ReplanKind = "declare-missing" | "split-file" | "move-ownership" | "self-conflict" | "empty-after-move";

export interface ReplanSuggestion {
  kind: ReplanKind;
  file: string;
  from: string;
  to: string;
  text: string;
}

export interface ReplanIssue {
  file: string;
  kind: ReplanKind;
  reason: string;
}

export interface ReplanEdit {
  sliceId: string;
  add: string[];
  remove: string[];
}

export interface ReplanResult {
  raw: Record<string, unknown>;
  edits: ReplanEdit[];
  manual: ReplanIssue[];
}

interface SliceLike {
  id: string;
  paths: readonly string[];
}

interface RawSlice {
  id?: unknown;
  paths?: unknown;
  [key: string]: unknown;
}

interface RawContract {
  slices?: RawSlice[];
  [key: string]: unknown;
}

/* 入参来自**原始 JSON**，paths 可能带尾斜杠（"lib/"）；比之前一定要归一，
   否则 "lib/".startsWith("lib//") 恒假，整条契约会被读成「没有声明者」。 */
const owns = (paths: readonly string[], file: string): boolean =>
  paths.some((p) => {
    const base = normalizePath(p);
    return file === base || file.startsWith(base + "/");
  });

/**
 * 重切建议：把「冲突归因」变成「契约该怎么改」。
 *
 * 只说「w2 改了 w1 的文件」等于让人自己推结论；这里直接点名改哪一侧、怎么改。
 */
export function suggestReplan(contract: { slices: readonly SliceLike[] }, rows: readonly ConflictRow[]): ReplanSuggestion[] {
  const out: ReplanSuggestion[] = [];
  for (const row of rows) {
    const claimants = contract.slices.filter((slice) => owns(slice.paths, row.file));
    const self = claimants.find((slice) => slice.id === row.id);
    if (!claimants.length) {
      out.push({ kind: "declare-missing", file: row.file, from: "", to: row.id, text: "把 " + row.file + " 加进切片 " + row.id + " 的 paths：现在没有任何切片声明过它" });
      continue;
    }
    if (self && claimants.length > 1) {
      const other = claimants.find((slice) => slice.id !== row.id);
      out.push({ kind: "split-file", file: row.file, from: other?.id ?? "", to: row.id, text: row.file + " 被 " + (other?.id ?? "另一方") + " 与 " + row.id + " 同时声明：契约本身漂移了，要么把它切成两个文件，要么只留一个声明者" });
      continue;
    }
    if (!self) {
      const owner = claimants[0]!;
      out.push({ kind: "move-ownership", file: row.file, from: owner.id, to: row.id, text: "把 " + row.file + " 的声明从 " + owner.id + " 挪给 " + row.id + "（实际改它的是 " + row.id + "）；或者让 " + row.id + " 撤回越界改动" });
      continue;
    }
    out.push({ kind: "self-conflict", file: row.file, from: row.id, to: row.id, text: row.file + " 的声明者自己就改了它，冲突来自另一侧分支的未声明改动：给另一侧补声明，或先在集成分支上落一次" });
  }
  return out;
}

/** 重切契约：算出对 contract.json 的增删；切不准的一律进 manual，由人决定。 */
export function replanContract(raw: unknown, rows: readonly ConflictRow[]): ReplanResult {
  const next = JSON.parse(JSON.stringify(raw ?? {})) as RawContract;
  const slices = Array.isArray(next.slices) ? next.slices : [];
  const pathsOf = (slice: RawSlice): string[] => (Array.isArray(slice.paths) ? slice.paths.map(normalizePath).filter(Boolean) : []);
  const edits = new Map<string, ReplanEdit>();
  const manual: ReplanIssue[] = [];
  const push = (sliceId: string, add: readonly string[], remove: readonly string[]): void => {
    const edit = edits.get(sliceId) ?? { sliceId, add: [], remove: [] };
    edits.set(sliceId, edit);
    for (const file of add) if (!edit.add.includes(file)) edit.add.push(file);
    for (const file of remove) if (!edit.remove.includes(file)) edit.remove.push(file);
  };
  const idOf = (slice: RawSlice): string => String(slice.id ?? "");

  for (const row of rows) {
    const claimants = slices.filter((slice) => owns(pathsOf(slice), row.file));
    const self = claimants.find((slice) => idOf(slice) === row.id);
    if (!claimants.length) {
      push(row.id, [row.file], []);
      continue;
    }
    if (self && claimants.length > 1) {
      manual.push({ file: row.file, kind: "split-file", reason: claimants.map(idOf).join(" 与 ") + " 都声明了它：契约本身漂移了，要么拆文件，要么删掉一个声明者" });
      continue;
    }
    if (!self) {
      const owner = claimants[0]!;
      const exact = pathsOf(owner).includes(normalizePath(row.file));
      if (exact) {
        push(idOf(owner), [], [row.file]);
        push(row.id, [row.file], []);
        continue;
      }
      manual.push({
        file: row.file,
        kind: "move-ownership",
        reason: idOf(owner) + " 声明的是目录（" + (pathsOf(owner).filter((p) => row.file.startsWith(p + "/"))[0] ?? "") + "）：前缀声明表达不了「这个目录里除它以外」，先把声明细化到文件级再 apply",
      });
      continue;
    }
    manual.push({ file: row.file, kind: "self-conflict", reason: "声明者自己改了它，冲突来自另一侧未声明的改动：给另一侧补声明，或先在集成分支落一次" });
  }

  /* 聚合判据：移除后某切片会变成「没有声明路径」时整组回退成人工判断。
     契约不允许空 paths（E_PATHS_EMPTY），自动生成一个必然不成立的契约等于把问题
     推迟到下一次 apply；而且必须连 add 侧一起回退，否则留下「两片都声明同一文件」。 */
  const blocked = new Map<string, string[]>();
  for (const [id, edit] of [...edits.entries()]) {
    const slice = slices.find((item) => idOf(item) === id);
    const existing = slice ? pathsOf(slice) : [];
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
    const slice = slices.find((item) => idOf(item) === edit.sliceId);
    if (!slice) continue;
    const existing = Array.isArray(slice.paths) ? slice.paths : [];
    const kept = existing.filter((p) => !edit.remove.some((r) => normalizePath(r) === normalizePath(p)));
    const added = edit.add.filter((file) => !kept.some((p) => normalizePath(p) === normalizePath(file)));
    slice.paths = [...kept, ...added];
  }
  return { raw: next as Record<string, unknown>, edits: [...edits.values()].filter((edit) => edit.add.length || edit.remove.length), manual };
}

/**
 * 闸门选片：显式切片优先，其次只挑上次红的，否则全量。
 *
 * 用 gateOk 回调而不是传整份 state —— 这个函数属于「重跑哪几片」的判断，
 * 不该知道 state.json 长什么样。
 */
export function selectGateTargets<T extends { id: string }>(
  entries: readonly T[],
  options: { onlyId?: string; retryFailed?: boolean; gateOk?: (id: string) => boolean } = {},
): T[] {
  if (options.onlyId) return entries.filter((entry) => entry.id === options.onlyId);
  if (options.retryFailed) return entries.filter((entry) => options.gateOk ? !options.gateOk(entry.id) : true);
  return [...entries];
}
