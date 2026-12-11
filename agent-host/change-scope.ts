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
  /**
   * 由 Host 自己推导范围时打开（`scope.nudge` 那条路）：
   *
   * 1. 不受「人数上限」约束 —— 那是防止模型一口气铺开 N 个 Agent 的闸门，
   *    不是防止 Host 把散活分给几个席位；
   * 2. 一条都推不出来时给 `no-files`，让调用方原样退回点名派活。
   */
  derive?: boolean;
  /** 推导档里能接活的席位 id（已按能力筛过）。 */
  deriveSeats?: readonly string[];
  /** 推导档里席位不够时由主 Agent 自己接。 */
  deriveDirector?: string;
  /** 推导档的额外范围线索（人刚选中的文件等）。 */
  derivePrefer?: string;
}

/**
 * Host 推导范围时能碰的**代码**文件。
 *
 * 为什么必须限白名单：写板镜像与状态文件（docs/measurements/*.csv、*.json、*.jsonl）
 * 每次会话都在改，撞上 HOT_PATH_GLOBS 的 JSON 通配就必然被判成热文件，只能硬拒。
 * 而"这条黑板记录是不是在派活"的判断不该依赖"此刻工作区脏不脏"。
 */
const DERIVE_CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|vue|svelte|css|scss)$/i;

/**
 * 一次导流最多拆给几个席位。
 *
 * 与 BOARD_MAX_ASSIGN_FILES 同理，是个硬上限而不是配置项：一条没有范围的请求
 * 要的是"有人接"，不是"把半个仓库切成五份并行改"。
 */
export const DERIVE_MAX_MOVES = 3;

/**
 * 范围该问人，还是该照着这条记录直接干。
 *
 * 有一条硬约束在起作用：**黑板是 append-only 的**。主 Agent 问「你要改哪个文件」只会在
 * 板上多一条 question，下一条用户记录又不会带 files —— 范围永远补不上，反而多一轮往返。
 * 所以问人只在两类情况值得：
 *   1. 人明确要的是设计/选型（「用 X 还是 Y」「要不要重写」），选错了是白干一整轮；
 *   2. 有候选但候选本身落在热文件上：并行改必然撞车，得人决定先改哪一个。
 * 其余情况一律自己推导着干 —— 猜错一个文件是几分钟，问错一次是一整轮。
 */
const DESIGN_QUESTION =
  /(要不要|该不该|选哪个|哪个方案|如何选型|vs\.?|还是用|用\s*\w+\s*还是|要不要重写|重写还是)/i;

export function scopeNeedsHuman(input: {
  text: string;
  /** 从真实索引里挑出的候选路径。 */
  candidates: readonly string[];
}): boolean {
  if (DESIGN_QUESTION.test(input.text)) return true;
  if (input.candidates.length === 0) return false;
  /* 候选全都撞热文件 → 先改哪个是人才能决定的事。 */
  return hotHits(input.candidates).length === input.candidates.length;
}

/**
 * 「人只说了要什么，没说改哪里」时的机械导流：把散活分给能接的席位。
 *
 * 背景（真实抱怨：「你怎么不是派子 agent 干活？」）：派活的入口一直是**点名** ——
 * 人得自己写 @Coder 或 assign。没点名就只有主 Agent 一个人干，四张席位卡永远空着；
 * 而工具集里明明给了 spawn_agent。这里补的是缺的那一环：Host 拿真实文件索引自己
 * 推导出改动范围，再按团队能力派出去，而不是提示模型"记得派活"。
 *
 * 三条不变量：
 *   1. **只挑能碰代码文件的东西**（文件 + 同时有 read 与 edit 能力的席位 / 主 Agent）。
 *      只读工具拿不到写范围，派过去只会让它干瞪眼。
 *   2. **热文件直接出局**：并行改必然撞车，判不准就不派，退回点名那条老路。
 *   3. **判不出就返回 null**：一个候选都没有时不硬凑，调用方保留原来的行为。
 */
export function deriveScopeMoves(input: {
  index: readonly string[];
  /** 接活的席位（顺序即优先级，已由调用方按能力筛过）。 */
  seats: readonly string[];
  /** 席位不够时由主 Agent 自己接（它有两套手脚）。 */
  directorId?: string;
  maxFiles?: number;
  maxMoves?: number;
  /** 原话：里面写到的代码路径优先派。 */
  prefer?: string;
  /** 附件路径等额外线索（同样只用来认人已经指出的路径）。 */
  hints?: readonly string[];
  /** 只派一个席位（Host 兜底导流用）：没人点名时不该同时惊动两个人。 */
  singleTarget?: boolean;
}): ScopeMove[] | null {
  const maxFiles = input.maxFiles ?? BOARD_MAX_ASSIGN_FILES;
  const maxMoves = Math.max(1, Math.min(input.maxMoves ?? DERIVE_MAX_MOVES, DERIVE_MAX_MOVES));
  const seats = [...new Set(input.seats.filter((seat) => seat.trim().length > 0))];
  if (seats.length === 0) return null;

  let pool = [...new Set(input.index.filter((file) => DERIVE_CODE_FILE.test(file)))].sort();
  if (pool.length === 0) return null;

  /**
   * 人点名的路径排最前。
   *
   * 推导原本只按"浅层 + 短名"排，于是「改一下 agent-host/change-scope.ts 的热文件判定」
   * 会被派去改一个更深更无关的文件 —— 人已经把答案写在句子里了。
   */
  const named = input.prefer ? mentionedPaths(input.prefer, pool).filter((file) => !hotHits([file]).length) : [];
  if (named.length > 0) pool = [...named, ...pool.filter((file) => !named.includes(file))];

  /**
   * 优先挑不在热文件上的候选：热路径（HOT_PATH_GLOBS）是"并行改必然冲突"的那批，
   * 当候选足够多时，避开它们比拒绝整条请求有用得多。
   */
  const cold = pool.filter((file) => hotHits([file]).length === 0);
  /** 排序用的主候选：冷文件够多就优先冷文件，否则全池（与点击后的判定口径一致）。 */
  const primary = cold.length >= 2 ? cold : pool;

  /**
   * 推导档只交**一个**人接：Host 自己挑的文件没有"谁的活"这层语义，
   * 一条请求同时交给 Coder 和 UI 只会让两边改到同一片区域。人手点名时才按 assign 多派。
   *
   * named 非空 = 人已经在句子里指了文件，那更是单点改动。
   */
  const limit = input.singleTarget ? 1 : Math.max(1, input.maxMoves ?? DERIVE_MAX_MOVES);
  const seatsForWork = [...seats];
  if (input.directorId && seatsForWork.length === 0) seatsForWork.push(input.directorId);

  /**
   * 候选只能来自【本次请求】的正文/附件，不能是索引里的任意文件。
   *
   * 截图的错就在这儿：人 @ 了席位（等于点名要谁干），请求本身没写范围，于是这里
   * "先浅后深"挑出 .pi/attachments/mxe39tcc-image.jpg —— 人随手贴的一张图，
   * 却被当成"这次要改的文件"去派活，还据此把派活拦了下来。
   * 文件索引只用来**展开/校验**人写下的范围（glob、后缀匹配），不用来**发明**范围。
   * 所以：derive 只有在正文或附件里真的指出了路径时才产出候选，否则返回 null，
   * 调用方照旧硬拒并催人补一句「改动范围：」。
   */
  const hinted = mentionedPaths([input.prefer ?? "", ...(input.hints ?? [])].join(" "), pool).filter(
    (file) => !hotHits([file]).length,
  );
  if (hinted.length === 0) return null;
  /** 同一批文件并发改必然撞车 → 文件数和席位取小，多出来的活留在原处。 */
  const count = Math.min(seatsForWork.length, hinted.length, Math.min(limit, maxMoves), maxFiles);
  if (count === 0) return null;

  /**
   * 人点名的排最前，其余「先浅后深」（入口文件优先，深埋 20 层的当候选没有意义）。
   *
   * 排序必须在这里做：上面把 named 拼进 pool 只是为了让它们进入候选集，
   * 这一段的无条件重排会把顺序又打回浅层优先 —— 人就白写了路径。
   */
  const ordered = [...primary].sort((a, b) => {
    const aNamed = named.includes(a) ? 0 : 1;
    const bNamed = named.includes(b) ? 0 : 1;
    if (aNamed !== bNamed) return aNamed - bNamed;
    const depth = a.split("/").length - b.split("/").length;
    return depth !== 0 ? depth : a.length - b.length || a.localeCompare(b);
  });

  const moves: ScopeMove[] = [];
  /** 每个席位只拿**一条**人点名过的路径：没点名的那些只是排序参考，不能变成范围。 */
  for (let i = 0; i < count; i += 1) {
    moves.push({ seat: seatsForWork[i]!, files: [hinted[i] ?? ordered[i]!] });
  }
  return moves;
}

/** 从正文里捞出可以用来搜候选的片段：ASCII 标识符 + 路径样式的词。 */
export function scopeQuery(text: string): string {
  const words = text.match(/[A-Za-z][A-Za-z0-9_./-]{2,}/g) ?? [];
  return words.slice(0, 8).join(" ");
}

/**
 * 人话里的路径样片段：`agent-host/change-scope.ts`、`lib/a.ts`、`Card.tsx`。
 *
 * 与 scopeQuery 分开：那个是给"人只说了要什么"用的模糊搜索，会抓一堆普通单词；
 * 这个是**明确指了文件**，命中就该排到最前面 —— 人打了路径还要被推导改到别的文件上，
 * 是最没道理的一种错。
 */
const PATH_LIKE = /[A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|rb|php|vue|svelte|css|scss)/gi;

export function mentionedPaths(text: string, index: readonly string[]): string[] {
  const typed = (String(text ?? "").match(PATH_LIKE) ?? []).map((hit) => hit.replace(/^\.\//, "").toLowerCase());
  if (typed.length === 0) return [];
  /** 命中规则：索引路径以它结尾（人常只写后缀，如 `change-scope.ts`），或它就在索引里。 */
  const hits: string[] = [];
  for (const file of index) {
    const lower = file.toLowerCase();
    if (typed.some((typedPath) => lower === typedPath || lower.endsWith("/" + typedPath))) hits.push(file);
  }
  return hits;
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

export interface SpecMove {
  seat: string;
  specs: string[];
}

/**
 * 范围从哪读：结构化 assign 优先，其次正文的「改动范围：」行。
 * 导出给 board-dispatch 判「这条到底写没写范围」——写没写决定是硬拒还是走推导。
 */
export function collectSpecs(entry: BoardEntry): SpecMove[] {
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

  if (input.derive && collectSpecs(entry).every((move) => move.specs.length === 0)) {
    /**
     * 推导档：人只说了要什么，Host 自己找范围（见 deriveScopeMoves）。
     * 一条都推不出来就照常给 `no-files`，让调用方退回点名派活 —— 这里不抛第二种错误。
     */
    const derived = deriveScopeMoves({
      index,
      seats: input.deriveSeats ?? [],
      /**
       * 范围线索取三处，缺一处就会误判：
       *   - entry.text：人自己写的路径；
       *   - attachments[].path：贴文件/图时带上的路径（@席位并贴文件的常见形态）；
       *   - input.derivePrefer：调用方算好的线索（例如人刚在反问里选中的文件）。
       */
      prefer: [entry.text, input.derivePrefer ?? ""].join(" "),
      hints: (entry.attachments ?? []).map((item) => item.path),
      ...(input.deriveDirector !== undefined ? { directorId: input.deriveDirector } : {}),
      maxFiles,
    });
    if (!derived) {
      return {
        ok: false,
        reason: "no-files",
        detail: "没有声明改动范围，也没能自己推导出可以派出去的代码文件。",
        candidates: suggestCandidates(entry, index),
      };
    }
    return finishMoves(derived, maxFiles, kindHint);
  }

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

  return finishMoves(moves, maxFiles, kindHint);
}

/**
 * 展开后的范围过两道机械闸：宽度上限、热文件。
 *
 * 单独成函数是因为两条入口（声明范围 / Host 推导范围）必须过同一套判据 ——
 * 抄两份的话，总有一天推导那条会绕开热文件检查，然后并行改同一个文件。
 */
function finishMoves(moves: ScopeMove[], maxFiles: number, kindHint: ChangeKind | null): ChangeScope | ScopeRejection {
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
