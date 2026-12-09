/**
 * 黑板记录 → 「这活该按哪条拓扑干」的唯一权威。
 *
 * 为什么必须有这个模块：主 Agent 总是自己干活，不是模型懒，是奖励结构如此 ——
 * 派活靠人/模型在正文里点名（`@Coder`、`assign:<seat>`），没点名就什么都不发生
 * （见 board-dispatch.ts 的 planSeatDispatch）。于是"协作"退化成"单 Agent + 四张空卡"。
 *
 * 这里把决定权从"点名"换成"范围"：Host 拿真实文件索引把 `assign[].files` 展开，
 * 算交集、查热文件、查宽度，判不了就**硬拒**。模型仍然可以声明想怎么分，
 * 但那只是 hint —— 写者不能挑审者，也不能靠一句模糊话把活留在自己手上。
 *
 * 判不准一律拒绝、不降级：静默降级成"单席位"会把文件撞车换个名字带回来，
 * 而拒绝的代价只是人补一句范围（催办里给候选路径，把写作变成选择题）。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import { BOARD_MAX_ASSIGN_FILES } from "../contract/domains/board.ts";
import { parseSeatAssignment } from "../lib/collab/assign.ts";
import { findSeat } from "../lib/collab/team.ts";
import { fuzzyScore } from "../lib/file-index.ts";

/** 四类拓扑。`release` 与 `review-only` 不参与并行判定，但仍是独立的一类。 */
export const CHANGE_KINDS = ["parallel-change", "serial-change", "review-only", "release"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** 拒绝理由：每条都对应一种真实事故，别合并成笼统的 "invalid"。 */
export const SCOPE_REJECT_REASONS = ["no-files", "unmatched-glob", "too-broad", "hot-file", "overlap"] as const;
export type ScopeRejectReason = (typeof SCOPE_REJECT_REASONS)[number];

/**
 * 「会撞车」的路径：并行改这些文件不是快，是必然冲突。
 *
 * 注意它和"高危需补审"不是同一份清单（那份在第 5 步与 artifact-gate 并线）：
 * 这里回答的是"能不能同时动手"，那边回答的是"要不要找人复核"。
 *
 * 维护方式只有一条：新增高危区域时加一行 glob，且这一行的改动本身要过 gate ——
 * 否则清单会悄悄长成"什么都要审"，等于把硬拒变成全员阻塞。
 */
export const HOT_PATH_GLOBS: readonly string[] = [
  "package.json",
  "package-lock.json",
  "electron-builder.yml",
  "tsconfig*.json",
  "build/**",
  ".github/workflows/**",
  "contract/**",
  "out/**",
  "release/**",
  "scripts/**",
  "**/*.generated.ts",
  "**/migrations/**",
];

/** 范围声明在正文里的抬头：dispatch.ts 要求派活正文首行写这个前缀。 */
const SCOPE_LINE = /^\s*[-*•·]?\s*(?:改动范围|files?|scope)\s*[：:]\s*(.+)$/im;

/** 正则元字符：逐个 includes，不写字符类字面量——Node 的 TS 剥离对此有解析歧义。 */
const REGEX_META = ".*+?^$()[]{}|\\";

const globCache = new Map<string, RegExp>();

/**
 * 最小 glob → 正则：只认 `**` / `*` / `?`。
 *
 * 不引第三方包是刻意的：`minimatch` 只在本仓 devDependencies 里，Host 运行时不带它；
 * `path.matchesGlob` 要 Node 22.5+，而本仓 engines 是 >=20。自己实现 30 行，
 * 行为锁在单测里，比多一个运行时依赖便宜。
 */
export function globToRegExp(glob: string): RegExp {
  const key = glob.trim();
  const cached = globCache.get(key);
  if (cached) return cached;
  const normalized = key.replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      const isDouble = normalized[i + 1] === "*";
      if (isDouble) {
        /* 双星后接斜杠时匹配零层目录：两级深度的 lib/x/a.ts 与一级的 lib/a.ts 都要认。 */
        if (normalized[i + 2] === "/") {
          out += "(?:[^/]+/)*";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += REGEX_META.includes(ch) ? "\\" + ch : ch;
  }
  const re = new RegExp("^" + out + "$");
  globCache.set(key, re);
  return re;
}

export function matchGlob(file: string, glob: string): boolean {
  return globToRegExp(glob).test(file.replace(/^\.\//, ""));
}

/** 一条派活：谁、能碰哪些文件。 */
export interface ScopeMove {
  seat: string;
  files: string[];
}

export interface ChangeScope {
  ok: true;
  kind: ChangeKind;
  moves: ScopeMove[];
  /** 去重后的全部触达文件（顺序稳定，便于断言与写板）。 */
  files: string[];
}

export interface ScopeRejection {
  ok: false;
  reason: ScopeRejectReason;
  /** 给人看的一句话，直接进催办记录。 */
  detail: string;
  /** 补范围时可直接勾选的候选路径（来自真实索引，不是猜的）。 */
  candidates: string[];
}

export interface ResolveScopeInput {
  entry: BoardEntry;
  /** 真实路径集：Host 侧由 file-index 给出，测试里直接注入。 */
  index: readonly string[];
  /** 一次派活最多覆盖多少文件：默认与契约上限一致，不另造魔法数。 */
  maxFiles?: number;
}

/** 从正文里捞出可以用来搜候选的片段：ASCII 标识符 + 路径样式的词。 */
export function scopeQuery(text: string): string {
  const words = text.match(/[A-Za-z][A-Za-z0-9_./-]{2,}/g) ?? [];
  return words.slice(0, 8).join(" ");
}

/** 补范围的候选：从真实索引里按正文关键词打分，只给前几个，别铺一屏。 */
export function suggestCandidates(entry: BoardEntry, index: readonly string[], limit = 5): string[] {
  const query = scopeQuery(entry.text);
  if (!query) return index.slice(0, limit);
  const scored = index
    .map((file) => ({ file, score: fuzzyScore(file, query) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((row) => row.file);
}

function isRelease(entry: BoardEntry): boolean {
  return (entry.refs ?? []).some((ref) => /^(inbound:)?gate$/i.test(ref.trim()));
}

/** 审稿类不需要范围：它不改文件。 */
function isReviewOnly(entry: BoardEntry): boolean {
  if (entry.kind === "artifact") return true;
  /**
   * 补审请求（refs 带 review-request）不需要范围：它只是读 commit 与跑验证，不改文件。
   * 没有这条，高危 solo 的补审会被"范围里有热文件"拦下 —— 而高危恰恰总落在热文件上。
   */
  if ((entry.refs ?? []).some((ref) => ref.trim() === "review-request")) return true;
  /* 中文分支不能带 \b：JS 的 \b 只认 ASCII 词边界，"审"后面跟汉字时根本没有边界。 */
  return /^\s*(?:\/?review\b|审|复核|看看)/i.test(entry.text) && (entry.assign ?? []).length === 0;
}

interface SpecMove {
  seat: string;
  specs: string[];
}

/** 范围从哪读：结构化 assign 优先，其次正文的「改动范围：」行。 */
function collectSpecs(entry: BoardEntry): SpecMove[] {
  const line = SCOPE_LINE.exec(entry.text);
  /* 正文自带的共享范围：黑板是 append-only 的，历史记录里大量派活只有一段散文，
     只认 assign[].files 会让那些记录永远派不出去。声明在哪都能算，但必须有。 */
  const shared = line ? [line[1]!] : [];
  const assigns = (entry.assign ?? []).filter((item) => item.task.trim().length > 0 && findSeat(item.seat));
  if (assigns.length > 0) {
    const seen = new Set<string>();
    const rows: SpecMove[] = [];
    for (const item of assigns) {
      const seat = findSeat(item.seat)!.id;
      if (seen.has(seat)) continue;
      seen.add(seat);
      const own = (item.files ?? []).map((file) => file.trim()).filter(Boolean);
      rows.push({ seat, specs: own.length > 0 ? own : shared });
    }
    return rows;
  }
  const single = parseSeatAssignment(entry);
  return [{ seat: single?.seatId ?? "director", specs: shared }];
}

function splitSpecs(specs: string[]): string[] {
  return specs
    .flatMap((spec) => spec.split(/[、,，\s]+/))
    .map((spec) => spec.trim().replace(/^\.\//, ""))
    .filter(Boolean);
}

function expand(specs: string[], index: readonly string[]): { files: string[]; unmatched: string[] } {
  const files = new Set<string>();
  const unmatched: string[] = [];
  for (const spec of splitSpecs(specs)) {
    let hit = 0;
    for (const file of index) {
      if (matchGlob(file, spec)) {
        files.add(file);
        hit += 1;
      }
    }
    if (hit === 0) unmatched.push(spec);
  }
  return { files: [...files].sort(), unmatched };
}

function hotHits(files: readonly string[]): string[] {
  return files.filter((file) => HOT_PATH_GLOBS.some((glob) => matchGlob(file, glob)));
}

/**
 * 唯一入口。返回值只有两种：可以按 `kind` 干，或必须拒。
 * 没有第三种"先干着看"——那正是文件撞车与出处缺失的来源。
 */
export function resolveChangeScope(input: ResolveScopeInput): ChangeScope | ScopeRejection {
  const { entry, index } = input;
  const maxFiles = input.maxFiles ?? BOARD_MAX_ASSIGN_FILES;

  if (isReviewOnly(entry)) {
    return { ok: true, kind: "review-only", moves: [], files: [] };
  }
  const kindHint: ChangeKind | null = isRelease(entry) ? "release" : null;

  const specs = collectSpecs(entry);
  if (specs.every((move) => move.specs.length === 0)) {
    return {
      ok: false,
      reason: "no-files",
      detail: "没有声明改动范围：请在 assign[].files 或正文「改动范围：」一行写清这次只动哪些文件。",
      candidates: suggestCandidates(entry, index),
    };
  }

  const moves: ScopeMove[] = [];
  for (const move of specs) {
    const { files, unmatched } = expand(move.specs, index);
    if (unmatched.length > 0) {
      return {
        ok: false,
        reason: "unmatched-glob",
        detail: "范围「" + unmatched.join("、") + "」在仓库里匹配不到任何文件（写错了路径，或者它已经被删）。",
        candidates: suggestCandidates(entry, index),
      };
    }
    if (files.length === 0) {
      return {
        ok: false,
        reason: "unmatched-glob",
        detail: "席位「" + move.seat + "」的范围展开后是空集。",
        candidates: suggestCandidates(entry, index),
      };
    }
    moves.push({ seat: move.seat, files });
  }

  const all = [...new Set(moves.flatMap((move) => move.files))].sort();
  if (all.length > maxFiles) {
    return {
      ok: false,
      reason: "too-broad",
      detail: "这次会碰 " + all.length + " 个文件，超过单次派活上限 " + maxFiles + " 个：拆成几条再派。",
      candidates: [],
    };
  }

  const hot = hotHits(all);
  if (hot.length > 0) {
    return {
      ok: false,
      reason: "hot-file",
      detail:
        "范围里有并发共享的热文件（" +
        hot.slice(0, 5).join("、") +
        "）：这些路径并行改必然撞车，请拆成串行的单点改动。",
      candidates: hot.slice(0, 5),
    };
  }

  for (let i = 0; i < moves.length; i += 1) {
    for (let j = i + 1; j < moves.length; j += 1) {
      const left = new Set(moves[i]!.files);
      const shared = moves[j]!.files.filter((file) => left.has(file));
      if (shared.length > 0) {
        return {
          ok: false,
          reason: "overlap",
          detail:
            "「" +
            moves[i]!.seat +
            "」与「" +
            moves[j]!.seat +
            "」都声明了同一些文件（" +
            shared.slice(0, 5).join("、") +
            "）：并行派出去只会互相覆盖。",
          candidates: shared.slice(0, 5),
        };
      }
    }
  }

  const kind: ChangeKind = kindHint ?? (moves.length >= 2 ? "parallel-change" : "serial-change");
  return { ok: true, kind, moves, files: all };
}
