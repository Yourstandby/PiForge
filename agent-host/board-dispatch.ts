/**
 * 黑板派活 → 真子 Agent 的 Host 侧兜底。
 *
 * 为什么放在 Host 而不是面板：面板那套「见到 assign 就 spawn」只在面板开着时才跑，
 * 而且要求模型自觉写 `assign`/`@seat`。模型换个说法、面板关掉，活就只停在黑板上，
 * Task Flow 永远只有四张空席位。这里在写板的唯一出口做一次判定：
 *   结构化 assign 优先 → 退到 `assign:<seat>` ref / `@seat` 开头 → 都不认就什么都不做。
 *
 * 幂等键是 (黑板 seq, 席位)：重连、重放、界面重挂载都不会把同一个席位拉起两次。
 * 同名子 Agent 已经在跑也直接跳过 —— 人和模型可能同时派同一个活。
 */
import {
  BOARD_MAX_ASSIGN_TASK_CHARS,
  BOARD_SCOPE_NUDGE_REF,
  type BoardAssignment,
  type BoardEntry,
} from "../contract/domains/board.ts";
import { parseSeatAssignment } from "../lib/collab/assign.ts";
import { CANDIDATE_REF_PREFIX, CHOICE_SELF_PICK, choicesFromRefs } from "../lib/collab/decision.ts";
import { findSeat, seatBriefing, type TeamSeat } from "../lib/collab/team.ts";
import { seatFor } from "./seat-registry.ts";
import { MAX_FLOW_HOPS, nextSeat, seatHandoffTask } from "../lib/collab/seat-flow.ts";
import { getCollabBoard } from "./collab-board.ts";
import {
  collectSpecs,
  deriveScopeMoves,
  resolveChangeScope,
  scopeNeedsHuman,
  suggestCandidates,
  type ChangeScope,
  type ScopeMove,
  type ScopeRejection,
} from "./change-scope.ts";
import { buildFileIndex } from "../lib/file-index.ts";
import { createSeatQueue, type SeatQueue } from "./seat-queue.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { deliveryRefFor, listSubagents, spawnSubagent, type SpawnSubagentInput } from "./subagents.ts";
import { describeDeliveryPolicy, deliveryPolicyOrDefault } from "../lib/collab/task-brief.ts";
import { pidAlive, readSessionLock } from "./session-digest.ts";
import { sessionLockBlock } from "../lib/collab/session-health.ts";
import { appendCrewStatus } from "./crew-status-log.ts";

const spawned = new Map<string, Set<string>>();

/**
 * Host 反问「要我改哪个文件？」时挂在那条提问上的 ref。
 *
 * 两条作用：面板据此认出这是可点的文件题（见 lib/collab/decision.ts 的 choicesForQuestion），
 * 以及人回答之后 applyScopePick 靠它找回题目。
 */
const SCOPE_PICK_REF = "scope-pick";
/** 「你自己找」的文案：与 decision.ts 的 CHOICE_SELF_PICK 同一句，面板的按钮就照它画。 */
const SCOPE_SELF_PICK = CHOICE_SELF_PICK;
/**
 * 自动流转的跳数：父会话 id → 已走跳数。
 *
 * 只存在内存里、只按父会话计数就够：目标不是精确审计，是给「席位产出又被当成输入」
 * 这种环路一个硬上限。Host 重启清空无妨 —— 重启本来就断掉了那条链。
 */
const flowHops = new Map<string, number>();

export interface DispatchTarget {
  seat: string;
  name: string;
  /** 已经拼好席位任务书的正文（不是黑板原文）。 */
  task: string;
}

/**
 * 从一条黑板记录里读出「该派谁」。拿不准就返回空 —— 认错一条会凭空拉起一个
 * 子 Agent（真的烧 token、真的改文件），比漏掉十条吵得多。
 */
/**
 * 「新一批派活」的起点：没有子 Agent 在跑、黑板尾部的记录也不再属于旧批次。
 *
 * 不按时间窗猜（人会停下来想很久），只看黑板自己有没有标记：一条以 `@席位`
 * 开头、或带 `assign:<seat>` 的记录就是一轮新派活的入口。
 */
export function isNewBatchStart(entry: BoardEntry): boolean {
  /* 机器生成的催办（gate 的「解除阻塞」）不算新批次：它没有具体活，只是提醒。 */
  if (isGateNudge(entry)) return false;
  if (planSeatDispatch(entry).length === 0) return false;
  return (entry.refs ?? []).every((ref) => !/^batch:/.test(ref));
}

/**
 * gate 的自动催办（"gate 还阻塞在这些条件上，请补齐：…"）。
 *
 * 这类记录的正文是机器拼的，里头虽然带着席位名单，但不是派活 —— 之前把它当成
 * 任务派了出去，一口气拉了 3 个 Coder（黑板 #42~#48）。识别它就一句话：
 * 带 `gate-fix` ref（见 collab-board 的解除阻塞）或正文以 gate 催办开头。
 */
export function isGateNudge(entry: BoardEntry): boolean {
  if ((entry.refs ?? []).some((ref) => ref.trim() === "gate-fix")) return true;
  return /^gate (还)?阻塞|^Gate is still blocked/i.test(entry.text.trim());
}

/**
 * 「范围被拦下」的催办记录（见 postScopeNudge）。
 *
 * 它带 assign 骨架，但那是给人点的候选，不是派活本身。认它只靠一个 ref：
 * 正文是机器拼的，拿正文判会像 gate 催办那样误判（那次一口气拉了 3 个 Coder）。
 */
export function isScopeNudge(entry: BoardEntry): boolean {
  return (entry.refs ?? []).some((ref) => ref.trim() === BOARD_SCOPE_NUDGE_REF);
}

/**
 * 席位解析的唯一入口：派活正文说它带什么能力，就必须和真正派出去的授权同源。
 *
 * 之前正文走 findSeat（常量），授权走 seatFor（带项目工卡覆盖）—— 人改了工卡以后，
 * 黑板上的任务书还印着旧能力，QA 照着正文验收会判错。有 cwd 就带上覆盖，没有
 * （老调用点、纯解析）回退出厂默认。
 */
function seatOf(value: string, cwd?: string | null): TeamSeat | undefined {
  return cwd ? seatFor(value, cwd) : findSeat(value);
}

export function planSeatDispatch(entry: BoardEntry, cwd?: string | null): DispatchTarget[] {
  /**
   * 人从面板写的是 note（输入框的类型按钮里没有 task），派活信号是内容：
   * `@Coder …` 开头或带 `assign:<seat>` ref。所以这里只挡掉明确不是派活的类型，
   * 不能写死 task —— 写死之后"人派活"这条路永远不触发。
   * question/answer 也收：人用问句派活（"这块谁来收？@qa"）很常见，
   * 而认不认得出派活本来就不看类型、只看 assign/mention。
   */
  if (entry.kind === "artifact" || entry.kind === "claim" || entry.kind === "grant") return [];
  if (isGateNudge(entry)) return [];
  /* 范围催办自己也带 assign，照原样派出去等于把被拦下的活又送一遍 —— 跳过。 */
  if (isScopeNudge(entry)) return [];
  const rows: DispatchTarget[] = [];
  const seen = new Set<string>();
  for (const item of entry.assign ?? []) {
    const seat = seatOf(item.seat, cwd);
    if (!seat || seen.has(seat.id)) continue;
    const task = item.task.trim();
    if (!task) continue;
    seen.add(seat.id);
    rows.push({ seat: seat.id, name: seat.name, task: seatBriefing(seat, task) });
  }
  if (rows.length > 0) return rows;

  const single = parseSeatAssignment(entry);
  if (!single) return [];
  const seat = seatOf(single.seatId, cwd);
  const task = single.text.trim();
  if (!seat || !task) return [];
  return [{ seat: seat.id, name: seat.name, task: seatBriefing(seat, task) }];
}

/**
 * 自动流转的下一棒（`PIFORGE_SEAT_AUTOROUTE=1` 才生效）。
 *
 * 和 planSeatDispatch 分开：那个读的是「作者明确点名」，这个读的是「上一棒交接给谁」。
 * 两件事混在一起的话，人在正文里随便提到一个标签就会自动起 Agent。
 */
export function planAutoRoute(
  sessionId: string,
  entry: BoardEntry,
  env: Record<string, string | undefined> = process.env,
  cwd?: string | null,
): DispatchTarget[] {
  const seatId = nextSeat({ entry, hops: flowHops.get(sessionId) ?? 0, env });
  if (!seatId) return [];
  const seat = seatOf(seatId, cwd);
  if (!seat) return [];
  return [{ seat: seat.id, name: seat.name, task: seatBriefing(seat, seatHandoffTask(entry, seat.id)) }];
}

export interface BoardDispatchInput {
  sessionId: string;
  entry: BoardEntry;
  cwd: string | null;
  /** 本会话黑板上已收口的交付 ref（`task:<id>`）：用来判断这个坐席是不是刚干完。 */
  handledRefs?: ReadonlySet<string>;
  /** 人点「解除阻塞」这类显式重跑：跳过"刚干完"的判重。 */
  force?: boolean;
  /** 测试注入；缺省走真实 spawnSubagent。 */
  spawn?: (input: Omit<SpawnSubagentInput, "seat">) => Promise<unknown>;
  /** 测试注入：环境变量（自动流转开关）。 */
  env?: Record<string, string | undefined>;
  /** 测试注入：真实路径集，跳过文件索引扫描。 */
  index?: readonly string[];
  /** 测试注入：文件索引来源（缺省走 buildFileIndex）。 */
  loadIndex?: (cwd: string) => Promise<string[]>;
  /**
   * 交付形态与合并权限（可选）。
   *
   * 两个都不给时按 canonical + human 走，并在任务文本里标「未显式声明」——
   * 静默默认会让一次「先本地看看」变成开 PR，那是最贵的一类误会。
   */
  deliveryMode?: string | null;
  mergeAuthority?: string | null;
  /**
   * 串行队列：给了就把 serial-change 交给常驻席位顺序消费，而不是每单起一个进程。
   * 缺省用常驻队列（Host 侧惰性创建）；传 null 表示直连 spawn，测试要同步断言时用。
   */
  queue?: SeatQueue | null;
}

/**
 * 协作 lane 里**能接改代码活**的席位：会写代码的那两个。
 *
 * 为什么不用"运行时工具面"判断：board-dispatch 跑在 Host 主进程里，拿不到子会话的
 * active tools；而席位声明（lib/collab/team.ts）只写 skill/mcp，不写工具集 ——
 * buildDesign 推导出来的 coder / ui 卡片上确实带着 read+edit，qa / ops 是验证与发布。
 * 这里按 TEAM_SEATS 的**顺序**取这两个，顺序即优先级（先 Coder 后 UI）。
 */
const WRITE_CAPABLE_SEAT_IDS: readonly string[] = ["coder", "ui"];

function writeCapableSeats(): string[] {
  return WRITE_CAPABLE_SEAT_IDS.filter((id) => findSeat(id) !== undefined);
}

/**
 * 人没写范围、也没点名的派活：先试着由 Host 自己推导范围，派给能接的席位。
 *
 * 三种结局，顺序不能换：
 *   1. 人问的是设计/选型，或候选全在热文件上 → 反问（这轮不 spawn，见 askForScope）；
 *   2. 推得出范围 → 按推导结果派（走 finishMoves 的同一套闸）；
 *   3. 推不出 → 返回 null，调用方原样退回旧行为（什么都不派）。
 */
/**
 * 自动导流的开关，默认开（与 PIFORGE_AUTO_RESUME 同一套惯例）。
 *
 * 这条兜底真正起子 Agent、真烧 token，所以必须留一个不回滚代码就能关掉的阀门：
 * 关掉之后行为回到"没人点名就什么都不派"。判据只认 "0"/"false"，别写成白名单 ——
 * 少一个值就等于悄悄把功能关掉。
 */
function autoDelegateEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const off = (env.PIFORGE_AUTO_DELEGATE ?? "").trim().toLowerCase();
  return off !== "0" && off !== "false";
}

/**
 * 人回答了「要我改哪个文件？」之后，把那个选择翻回一条能派出去的任务。
 *
 * 这一步不做的话，反问就等于把活变成人肉抄路径：人点了按钮，Host 只看到板上多了
 * 一句「2. lib/foo.ts」，既不会派活也不回话。返回 null 表示"这条不是对我那句反问的回答"，
 * 调用方照常走原来的路（人真的换了个话题也不该被劫持）。
 *
 * 认法（三条都要）：
 *   1. 作者是人；
 *   2. 板上还挂着一条带 scope-pick 的提问（没挂就成了翻旧账）；
 *   3. 正文是编号（1..N）或直接写的路径 / 「你自己找」。
 */
export function resolveScopePick(
  input: BoardDispatchInput,
  index: readonly string[],
): { task: string; files: string[] } | null {
  if (!autoDelegateEnabled(input.env ?? process.env)) return null;
  if ((input.entry.author?.role ?? "").trim().toLowerCase() !== "user") return null;

  const board = getCollabBoard(getAgentDir(), input.sessionId);
  const ask = board
    .read({ limit: 50 })
    .entries.filter((row) => row.seq < input.entry.seq && (row.refs ?? []).includes(SCOPE_PICK_REF))
    .pop();
  if (!ask) return null;

  /* 选项与 refs 同序（见 askForScope）：choicesFromRefs 的最后一项就是「你自己找」。 */
  const choices = choicesFromRefs(ask.refs);
  const files = choices.flatMap((choice) => (choice.file ? [choice.file] : []));
  const text = input.entry.text.trim();

  const pick = /^(?:#|第)?\s*(\d{1,2})\s*(?:个|条)?[\.、)）]?\s*$/.exec(text);
  if (pick) {
    const at = Number(pick[1]) - 1;
    if (files[at]) return { task: input.entry.text, files: [files[at]!] };
    /* N 恰好是「你自己找」那一项：不指定文件，交给推导。 */
    if (at === files.length) return { task: input.entry.text, files: [] };
    return null;
  }
  /**
   * 「你自己找」= 人授权 Host 从索引里挑，此时问句本身（上一条）就是范围线索。
   * 用上一条提问的正文当 task：否则推导只看到「你自己找」四个字，一个路径都认不出，
   * 又退回去硬拒 —— 人会以为按钮坏了。
   */
  if (/(自己找|你看着办|你决定|任意|随便)/.test(text)) {
    return { task: ask.text.trim() || input.entry.text, files: [] };
  }

  /* 人直接把路径打了出来：路径必须真的在索引里，否则宁可不认（写错了就白改一个文件）。 */
  const typed = files.filter((file) => text.includes(file));
  if (typed.length > 0) return { task: input.entry.text, files: typed.slice(0, 1) };
  return null;
}

function planDerivedDispatch(input: BoardDispatchInput, index: readonly string[]): DispatchTarget[] | null {
  if (!autoDelegateEnabled(input.env ?? process.env)) return null;
  /* 只认人 / 主 Agent 写的记录：席位自己的产出再触发推导就是套娃。 */
  const role = (input.entry.author?.role ?? "").trim().toLowerCase();
  if (role !== "user" && role !== "parent") return null;
  if (input.entry.kind === "artifact" || input.entry.kind === "claim" || input.entry.kind === "grant") return null;
  if (isGateNudge(input.entry) || isScopeNudge(input.entry)) return null;

  /**
   * 人刚回答完「要我改哪个文件？」：那条回答本身就是派活指令。
   *
   * 必须排在推导**前面**：回答的正文（"1" / "你自己找"）在推导看来只是一句没有范围的话，
   * 先推就会拿到 null 直接返回，人点了按钮却什么也没发生 —— 上一版就是这么卡住的。
   */
  const picked = resolveScopePick(input, index);
  /**
   * 「你自己找」不带文件：这时才轮到推导。
   *
   * 上一版把 picked 直接当派活指令，files 为空就等于"范围为空"，于是人点了「你自己找」
   * 反而被硬拒 —— 按钮看起来坏了。现在：先按索引推，推得出来就派（任务书说清是
   * 人授权自己挑的），推不出来照常硬拒并催人补范围。
   */
  if (picked && picked.files.length === 0) {
    const moved = deriveScopeMoves({
      index,
      seats: writeCapableSeats(),
      /* task 是上一条提问的正文（见 resolveScopePick）：那里才有真正的路径线索。 */
      prefer: picked.task,
      singleTarget: true,
    });
    if (!moved || moved.length === 0) return null;
    return moved.map((move) => {
      const seat = seatOf(move.seat, input.cwd);
      const name = seat?.name ?? move.seat;
      const task = [
        input.entry.text.trim(),
        "",
        /*
         * 「改动范围：」必须紧贴冒号：SCOPE_LINE 是行首锚定的 `改动范围：<内容>`，
         * 写成「改动范围（说明）：路径」会让 ChangeScope 读不到路径，派活又被自己拦下。
         * 说明放到下一行，纯文本。
         */
        move.files.length > 0
          ? "改动范围：" + move.files.join("、") + "\n（人说的是「你自己找」，范围由 Host 按代码索引挑的）"
          : "改动范围：人授权你自己从代码索引里挑，先 board post 一句你选了哪些文件再动手。",
        "按这个范围改；如果确实该改别的文件，先 board post 一条说明再动手。",
      ].join("\n");
      return { seat: move.seat, name, task: seat ? seatBriefing(seat, task) : task };
    });
  }
  if (picked) {
    const seatId = writeCapableSeats()[0] ?? "coder";
    const seat = seatOf(seatId, input.cwd);
    const name = seat?.name ?? seatId;
    const scopeFiles = picked.files.length > 0
      ? picked.files
      : deriveScopeMoves({ index, seats: writeCapableSeats(), prefer: input.entry.text, singleTarget: true })
          ?.map((move) => move.files[0] ?? "") ?? [];
    const task = [
      input.entry.text.trim(),
      "",
      "改动范围（从上一条反问里选的）：" + (scopeFiles.join("、") || "（没有具体文件，按代码索引自己挑）"),
      "按这个范围改；如果确实该改别的文件，先 board post 一条说明再动手。",
    ].join("\n");
    return [{ seat: seatId, name, task: seat ? seatBriefing(seat, task) : task }];
  }

  /**
   * 先试着自己推：推得出来就不打扰人。
   *
   * 顺序不能反 —— 先问再推，会把「帮我修登录页的报错」这种活也变成一轮反问：
   * 候选总是有的（索引里总能模糊出一两个路径），而人已经说清要什么了。
   */
  /** prefer：人原话里写到的路径排最前（见 change-scope 的 mentionedPaths）。 */
  const moves = deriveScopeMoves({
    index,
    seats: writeCapableSeats(),
    prefer: input.entry.text,
    singleTarget: true,
  });
  if (!moves || moves.length === 0) return null;

  const candidates = suggestCandidates(input.entry, index);
  if (scopeNeedsHuman({ text: input.entry.text, candidates })) {
    askForScope(input, candidates, moves.map((move) => move.files[0] ?? ""));
    return null;
  }

  return moves.map((move) => {
    const seat = seatOf(move.seat, input.cwd);
    const name = seat?.name ?? move.seat;
    const task = [
      input.entry.text.trim(),
      "",
      "改动范围（Host 按文件索引推导，不是人写的）：" + move.files.join("、"),
      "确认它确实该改；如果你判断该改的是别的文件，先 board post 一条说明再动手。",
    ].join("\n");
    return {
      seat: move.seat,
      name,
      task: seat ? seatBriefing(seat, task) : task,
    };
  });
}

/**
 * 反问：范围推不出来时，用**一问一选**问人，而不是猜一个文件就开干。
 *
 * 写成 kind="question" 是必须的：面板把挂着的 question 渲染成选项框
 * （lib/collab/decision.ts 的 openQuestion / choicesFromText），人点一下就能回答；
 * 写成 note 就只是一段散文，人还得自己想怎么回。
 */
function askForScope(input: BoardDispatchInput, candidates: readonly string[], likely: readonly string[]): void {
  /* 先摆 Host 自己会选的那个，再摆模糊搜出来的，人点第一个就是照它干。 */
  const options = [...new Set([...likely, ...candidates])]
    .filter((file) => file.length > 0)
    .slice(0, 3)
    .map((file) => file.replace(/^\.\//, ""));
  /**
   * 「你自己找」永远排在第 N+1 位：它不是文件，是一条许可（见 SCOPE_PICK_REF）。
   *
   * 选项必须与 refs 里 candidate:<path> 的顺序严格对应 —— applyScopePick 就是按
   * 这个顺序把人的选择翻回路径的，错一位就会改到别的文件上。
   */
  const numbered = options.map((file, i) => i + 1 + ". " + file);
  numbered.push(options.length + 1 + ". " + SCOPE_SELF_PICK);
  const text = [
    "这条没写改动范围，我不敢替你猜（问一次比白干一整轮便宜）。",
    "要我改哪个？\n" + numbered.join("\n"),
    "回一句编号即可；也可以直接写「改动范围：路径」。",
  ].join("\n");
  try {
    getCollabBoard(getAgentDir(), input.sessionId).post({
      author: { id: "agent:" + input.sessionId, name: "主 Agent", role: "parent" },
      kind: "question",
      text,
      summary: "要改哪个文件？",
      refs: [...options.map((file) => CANDIDATE_REF_PREFIX + file), SCOPE_PICK_REF],
    });
  } catch {
    /* 问不出去不该挡住这一轮：调用方会退回旧行为（不派活）。 */
  }
}

/** 真实索引：只要文件，不要目录 —— 目录不是可派活的范围。 */
async function loadScopeIndex(cwd: string): Promise<string[]> {
  const { entries } = await buildFileIndex(cwd);
  return entries.filter((entry) => !entry.isDir).map((entry) => entry.path);
}

/**
 * 范围没写清时留一条可勾选的催办，而不是静默把活留给主 Agent。
 *
 * 为什么必须留痕：静默不派 = 表面上"这轮没安排人"，实际是主 Agent 自己上手了 ——
 * 那正是这套设计要消灭的退化。人下次进来要能看见"这里被拦下过、缺什么"。
 */
/** 催办里那句可重派的任务正文：优先这条派活自己写的任务，其次正文。 */
function rawTaskOf(entry: BoardEntry, seatId: string | null): string {
  const rows = entry.assign ?? [];
  const own = seatId === null ? undefined : rows.find((row) => (findSeat(row.seat)?.id ?? row.seat) === seatId);
  const picked = own ?? rows.find((row) => row.task.trim().length > 0);
  /* 范围声明行不重复带进任务书：它是给 Host 判范围的，不是给席位读的活。 */
  const text = (picked ? picked.task : parseSeatAssignment(entry)?.text ?? entry.text)
    .split("\n")
    .filter((line) => !/^\s*[-*•·]?\s*(?:改动范围|files?|scope)\s*[：:]/i.test(line))
    .join(" ");
  return text.replace(/\s+/g, " ").trim().slice(0, BOARD_MAX_ASSIGN_TASK_CHARS);
}

/**
 * 范围没写清时留一条**可重派**的催办，而不是一段散文。
 *
 * 拒绝本身是对的（判不准就不派），但拒绝必须带一条恢复路径：候选路径已经由真实
 * 索引算出来了，让它继续降级成一行等宽灰字，人就只能自己复制、自己重写一遍。
 * 这里把候选写成 assign 骨架（files = 候选），面板据此渲染成范围卡 + 一键重派；
 * 机器侧重发一条带 assign[].files 的新记录即可。本条带 BOARD_SCOPE_NUDGE_REF，
 * planSeatDispatch 见了就跳过 —— 催办不是派活。
 */
function postScopeNudge(
  sessionId: string,
  rejection: ScopeRejection,
  targets: readonly DispatchTarget[],
  entry: BoardEntry,
): void {
  try {
    const files = rejection.candidates.slice(0, 5).map((file) => file.replace(/^\.\//, ""));
    const assign: BoardAssignment[] = targets
      .slice(0, 3)
      .map((target) => ({ seat: target.name, task: rawTaskOf(entry, target.seat), files }))
      .filter((row) => row.task.length > 0 && files.length > 0);
    getCollabBoard(getAgentDir(), sessionId).post({
      author: { id: "agent:" + sessionId, name: "主 Agent", role: "parent" },
      kind: "note",
      text:
        "范围没写清，派活已拦下。" +
        rejection.detail +
        (files.length > 0
          ? "\n候选范围（来自真实索引）：" +
            files.join("、") +
            "\n确认或改写后重发一条带 assign[].files（或正文「改动范围：」一行）的记录。"
          : ""),
      summary: "范围没写清 · 已拦下派活",
      refs: ["blocked-missing-scope", "reason:" + rejection.reason, BOARD_SCOPE_NUDGE_REF],
      ...(assign.length > 0 ? { assign } : {}),
    });
  } catch {
    /* 写板失败不影响"没有派活"这个事实 */
  }
}

function noteFailure(sessionId: string, target: DispatchTarget, reason: string): void {
  try {
    getCollabBoard(getAgentDir(), sessionId).post({
      author: { id: "agent:" + sessionId, name: "主 Agent", role: "parent" },
      kind: "note",
      text: target.name + " 自动派活失败：" + reason,
      summary: "自动派活失败 · " + target.name,
    });
  } catch {
    /* 写板失败不影响派发结果 */
  }
}

type SpawnSeat = NonNullable<BoardDispatchInput["spawn"]>;

/** 每个会话一条串行队列（= 常驻席位）。 */
const seatQueues = new Map<string, SeatQueue>();

/**
 * 惰性建队列：serial-change 第一次进来才创建，单 Agent 会话永远不付这份成本。
 *
 * 之前队列只是「可选注入」，Host 侧从不创建 —— 代码在、单测绿、运行时一次没生效。
 * 这正是「看着做完其实没通」的那类缺口，所以这里改成缺省就有。
 */
function queueForSession(sessionId: string, spawn: SpawnSeat): SeatQueue {
  const existing = seatQueues.get(sessionId);
  if (existing) return existing;
  const queue = createSeatQueue({
    run: async (job) => {
      await spawn({
        name: job.name ?? job.seat,
        task: job.task,
        cwd: job.cwd ?? process.cwd(),
        parentSessionId: job.sessionId,
      });
    },
    onStall: (job, elapsedMs) => {
      noteFailure(
        job.sessionId,
        { seat: job.seat, name: job.name ?? job.seat, task: job.task },
        "队列里超过 " + Math.round(elapsedMs / 1000) + " 秒还没结束",
      );
    },
  });
  seatQueues.set(sessionId, queue);
  return queue;
}

/** 测试/面板可读：这个会话的常驻席位队列（没建过就是 undefined）。 */
export function seatQueueFor(sessionId: string): SeatQueue | undefined {
  return seatQueues.get(sessionId);
}

/**
 * 停掉某个席位时，把它**还没开跑**的活从队列里撤掉；返回撤掉的条数。
 *
 * 只清排队中的：正在跑的那一份要靠真 abort 停（见 lib/collab/dispatch.ts 的
 * stopCollabAgent）。不清队列的话，被停的这一份一收尾，pump 立刻取下一份 ——
 * 人看到的就是「刚打断，主 Agent 又派了一份一样的活」。
 *
 * name 缺省返回 0 而不是清整条会话：不知道是谁就整队清空，会顺手杀掉别人的待办。
 */
export function dropSeatJobs(sessionId: string, name: string | undefined): number {
  if (!name) return 0;
  const queue = seatQueues.get(sessionId);
  if (!queue) return 0;
  return queue.drop((job) => (job.name ?? job.seat) === name);
}

/** 退出协作时关掉：之后再入队返回 closed，不给已结束的会话继续攒活。 */
export function closeSeatQueue(sessionId: string): void {
  const queue = seatQueues.get(sessionId);
  if (!queue) return;
  queue.close();
  seatQueues.delete(sessionId);
}

/**
 * 派活判定：派不派得出去、碰哪些文件、为什么没派。
 *
 * 单独拎出来是因为**判定和代价要分开**：判定是纯的（点没点席位名 + 文件索引 + 范围规则），
 * 代价是 spawn 一整套会话。之前两者焊死在一个函数里，调用方为了拿到判定结果只能等
 * spawn，于是写板热路径只能 fire-and-forget —— 被拦下这件事永远回不到模型的工具结果里。
 */
export type DispatchVerdict =
  | { ok: true; cwd: string; targets: DispatchTarget[]; scope: ChangeScope; auto: DispatchTarget[] }
  | {
      ok: false;
      /** no-target 不算事故（大多数 post 本来就不是派活），别去催办。 */
      kind: "no-target" | "no-cwd" | "index" | "scope";
      targets: DispatchTarget[];
      note: string;
      rejection?: ScopeRejection;
    };

export async function planDispatch(input: BoardDispatchInput): Promise<DispatchVerdict> {
  /**
   * 明确点名优先：人写了 `@qa` 就是他自己的决定，不该被自动流转改道。
   * 没有点名时才看上一棒交接给谁。
   */
  const explicit = planSeatDispatch(input.entry, input.cwd);
  const auto = explicit.length === 0
    ? planAutoRoute(input.sessionId, input.entry, input.env ?? process.env, input.cwd)
    : [];
  let targets = explicit.length > 0 ? explicit : auto;
  /**
   * 没有点名时的兜底（见 planDerivedDispatch）：人只说了要什么、没写范围，
   * 由 Host 推导后派 —— 要么派得出去，要么先在板上反问问人。
   */
  if (targets.length === 0) {
    const derived = input.index ? planDerivedDispatch(input, input.index) : null;
    if (derived && derived.length > 0) targets = derived;
  }
  if (targets.length === 0) return { ok: false, kind: "no-target", targets, note: "" };
  if (!input.cwd) {
    return { ok: false, kind: "no-cwd", targets, note: "不知道会话的工作目录" };
  }
  const cwd = input.cwd;

  /**
   * 派出去之前先判范围：Host 是唯一权威（见 docs/collab-routing-design.md）。
   * 判不了就拒并催办；静默降级成"单席位"会把文件撞车换个名字带回来。
   */
  let index = input.index;
  if (!index) {
    try {
      index = await (input.loadIndex ?? loadScopeIndex)(cwd);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, kind: "index", targets, note: "读不到文件索引：" + reason };
    }
  }
  /**
   * 推导档：判据不是「没人点名」，而是「这条记录没有任何文件范围线索」——
   * assign[].files 与正文的「改动范围：」行都没有时，才由 derive 自己去索引里挑。
   *
   * 上一版写成「explicit===0 && auto===0」，于是人在面板里 @ 了席位（显式点名）却没有
   * 文件范围——人从面板派活永远带不了 assign[].files——就既不推导也不推导不出任何文件，
   * 100% 被 resolveChangeScope 判成 scope 拒掉并发一条橙色催办。
   */
  const derived =
    targets.length > 0 && !collectSpecs(input.entry).some((move) => move.specs.length > 0);
  /** 人回答「要我改哪个文件？」时选定的文件：范围以它为准，不必再让 derive 自己挑。 */
  const picked = derived ? resolveScopePick(input, index) : null;
  /**
   * 「你自己找」时 picked.files 为空，但 picked.task 是上一条提问的正文 —— 那才是范围线索。
   * 只把 picked.files 传下去，推导看到的仍是「你自己找」四个字，于是读不到任何路径、判成
   * no-files，人点了按钮反而被拦下。
   */
  const pickedHint = picked ? [picked.task, ...picked.files].join(" ").trim() : "";
  if (picked && picked.files.length > 0) {
    /** 选定的文件要能展开（写错路径就白改），展开失败照常走下面的硬拒。 */
    const scope = resolveChangeScope({
      entry: { ...input.entry, text: input.entry.text + "\n改动范围：" + picked.files.join(" ") },
      index,
      derive: true,
      deriveSeats: targets.map((target) => target.seat),
    });
    return scope.ok
      ? { ok: true, cwd, targets, scope, auto }
      : { ok: false, kind: "scope", targets, note: "范围没写清：" + scope.detail, rejection: scope };
  }
  const scope = resolveChangeScope(
    derived
      ? {
          entry: input.entry,
          index,
          derive: true,
          deriveSeats: targets.map((target) => target.seat),
          /* 人刚选的文件也要一起传：合成正文里那行「改动范围：」在 derive 档之前不会被读。 */
          ...(pickedHint.length > 0 ? { derivePrefer: pickedHint } : {}),
        }
      : { entry: input.entry, index },
  );
  if (!scope.ok) {
    return { ok: false, kind: "scope", targets, note: "范围没写清：" + scope.detail, rejection: scope };
  }
  /* auto 也要带出去：自动流转的跳数只在"这一次是自动叫醒的"时才计。 */
  return { ok: true, cwd, targets, scope, auto };
}

export interface DispatchPreflight {
  /** 这条记录看起来就是在派活（认出了席位）：普通 note 不该被标成「没派出去」。 */
  intent: boolean;
  /** 判定通过；能不能真跑起来还取决于去重与队列。 */
  willDispatch: boolean;
  seats: string[];
  files: string[];
  /** 没派出去时给模型看的一句话（带候选范围），写进工具结果。 */
  note: string | null;
}

/**
 * 派活预检：只判定，不 spawn、不写板。
 *
 * 存在的理由：派活是 fire-and-forget 的，被拦下时工具结果里只有"写板成功" ——
 * 模型以为活已经派出去了，接着自己上手干，正是这套设计要消灭的那个退化。
 * 文件索引有缓存，所以这一步便宜到可以放在写板热路径上 await。
 */
export async function preflightDispatch(input: BoardDispatchInput): Promise<DispatchPreflight> {
  const verdict = await planDispatch(input);
  if (verdict.ok) {
    return {
      intent: true,
      willDispatch: true,
      seats: verdict.targets.map((target) => target.name),
      files: verdict.scope.files,
      note: null,
    };
  }
  const seats = verdict.targets.map((target) => target.name);
  if (verdict.kind === "no-target") {
    return { intent: false, willDispatch: false, seats, files: [], note: null };
  }
  const candidates = verdict.rejection?.candidates ?? [];
  const hint =
    candidates.length > 0 ? "候选范围：" + candidates.slice(0, 5).join("、") + "。" : "";
  return {
    intent: true,
    willDispatch: false,
    seats,
    files: [],
    note: verdict.note + " " + hint + "重发一条带 assign[].files（或正文「改动范围：」一行）的记录。",
  };
}

/**
 * 预检结果 → 贴进工具结果里的那句话。
 *
 * 两个方向都必须说清，否则模型会退化回「嘴上派活、手上自己干」：
 *  - 通过了：告诉它「已经交出去了」。不说，它就把这次 post 当成只是留了个备注，
 *    转手自己改文件 —— 席位的活被主 Agent 抢着干完，人还以为派活通道是通的。
 *  - 被拦了：告诉它为什么没派（见 preflightDispatch 的 note），别以为写板成功就是派了活。
 *
 * 普通 note 一律不给提示：每条记录都挂一行告警等于没有告警。
 */
export function dispatchHint(pre: DispatchPreflight): string | null {
  if (!pre.intent) return null;
  if (pre.willDispatch) {
    if (pre.seats.length === 0) return null;
    return (
      "→ 已交给席位：" +
      pre.seats.join("、") +
      "。这条由子 Agent 执行，你不要自己上手做同一件事，等它把结果写回黑板。"
    );
  }
  return pre.note ? "⚠ 未派活：" + pre.note : null;
}

/**
 * 派活并拉起子 Agent。返回真正拉起的席位名；不抛错（调用方是写板的热路径）。
 */
/**
 * 会改文件的席位：只有它们需要独享 worktree。
 *
 * 与 lib/collab/model.ts 的 "能接改代码活的席位" 同源（Coder / UI），但这里按
 * **席位 id** 收成常量，而不是每轮跑一遍团队表 —— 派活热路径上少一次遍历。
 */
const WRITE_SEATS: ReadonlySet<string> = new Set(["coder", "ui"]);

export async function dispatchSeatAgents(input: BoardDispatchInput): Promise<string[]> {
  const verdict = await planDispatch(input);
  if (!verdict.ok) {
    if (verdict.kind === "scope" && verdict.rejection) {
      postScopeNudge(input.sessionId, verdict.rejection, verdict.targets, input.entry);
      /* 被范围拦下也是一次「这个 worker 现在不能动手」：徽标不能显示「空闲」。 */
      for (const target of verdict.targets) {
        noteCrewStatus(input.cwd, target.name, statusLine("blocked", "范围被拦下：" + verdict.rejection.detail));
      }
    } else if (verdict.note) {
      for (const target of verdict.targets) noteFailure(input.sessionId, target, verdict.note);
    }
    return [];
  }
  const { targets, scope, cwd, auto } = verdict;
  /**
   * 工作区锁在别的活进程手里时拒绝派活。
   *
   * 为什么拦在派活这一层而不是拦聊天：聊天只读，冲突不了；派出去的是**会改同一批文件**
   * 的子 agent，两个会话同时派就是不可回滚的混写。锁本身由会话创建时抢（rpc-manager）。
   */
  const lockNote = sessionLockNote(cwd, input.sessionId);
  if (lockNote) {
    for (const target of targets) noteFailure(input.sessionId, target, lockNote);
    /* 被锁拦下的席位也要落一行：没这一行，面板只能看到「派活失败」，看不出「它在等锁」。 */
    for (const target of targets) noteCrewStatus(cwd, target.name, statusLine("blocked", lockNote));
    return [];
  }
  /**
   * 交付策略钉进任务文本：worker 与人在同一处看到「做完算不算完、谁点头才合」。
   *
   * 解析失败只可能是参数不合法（半声明 / 拼错值）。原来这里是同步抛，而且抛在
   * 任何 noteFailure 之前 —— 调用方 .catch 一吞，黑板上就只剩「派活成功」的记录，
   * 一个子 agent 都没起，谁也看不出为什么没动静。所以这里改成落一条失败留痕再
   * 返回空：不抛、不 spawn，但人要能在板上看到这件事被拒了。
   */
  let deliveryLine: string;
  try {
    deliveryLine = describeDeliveryPolicy(
      deliveryPolicyOrDefault({ mode: input.deliveryMode, mergeAuthority: input.mergeAuthority }),
    );
  } catch (error) {
    const reason = "交付策略不合法：" + (error instanceof Error ? error.message : String(error));
    for (const target of targets) noteFailure(input.sessionId, target, reason);
    return [];
  }
  const dispatchTargets = targets.map((target) => ({ ...target, task: target.task + "\n\n" + deliveryLine }));
  /** 只有串行类才进队列：并行类要的是同时开跑，排队等于把并行退化成串行。 */
  const serialQueue =
    scope.kind !== "serial-change"
      ? null
      : input.queue === null
        ? null
        : (input.queue ?? queueForSession(input.sessionId, input.spawn ?? spawnSubagent));

  const done = spawned.get(input.sessionId) ?? new Set<string>();
  spawned.set(input.sessionId, done);
  const running = new Set(
    listSubagents()
      .filter((agent) => agent.parentSessionId === input.sessionId && agent.status === "running")
      .map((agent) => agent.name),
  );

  /**
   * 人开始新一批派活时收掉上一批的清单：
   * 交付清单原来只认 `task:<id>` 声明、永不退场，于是"新任务开启"之后右栏还挂着
   * 上一批的 4 个已交付行。这里写一条 `batch:<seq>` 的 task 记录当分代标记，
   * 面板只渲染本代清单（见 lib/collab/model.ts 的 buildView）。
   * 只在真派出去的这一条上写，且每个入口只写一次（靠 refs 判重）。
   */
  const batchRef = "batch:" + input.entry.seq;
  if (isNewBatchStart(input.entry)) {
    try {
      getCollabBoard(getAgentDir(), input.sessionId).post({
        author: { id: "agent:" + input.sessionId, name: "主 Agent", role: "parent" },
        kind: "task",
        text: "新一批派活",
        summary: "新一批派活",
        refs: [batchRef],
      });
    } catch {
      /* 分代标记写不进去不该挡住派活本身 */
    }
  }

  /**
   * 把这次派活的改动范围钉在黑板
   *
   * 为什么必须写进去：QA 的验收口径是「git show 拿到的文件 vs 声明范围」，而声明
   * 原本只活在派活那条记录的正文里（人写的「改动范围：」一行）—— 推导演出来的
   * 范围（derive 档）根本没有正文可读，QA 于是永远查不到边界，只能凭感觉。
   *
   * 这条记录带 `scope:<文件列表>`，是**机器写的事实**，与正文散文分开：
   *  - auditCommittedDelivery 的 declared 直接读它；
   *  - 它不参与派活判定（planSeatDispatch 只认 assign / @席位），不会凭空多派一单。
   * 每个入口只写一次（靠 refs 里的 seq 判重：同一条派活重复投递不重复写）。
   */
  if (scope.files.length > 0) {
    try {
      const board = getCollabBoard(getAgentDir(), input.sessionId);
      const marker = "scope:" + input.entry.seq;
      const already = board.read({ limit: 40 }).entries.some((row) => (row.refs ?? []).includes(marker));
      if (!already) {
        board.post({
          author: { id: "agent:" + input.sessionId, name: "主 Agent", role: "parent" },
          kind: "note",
          text: "改动范围：" + scope.files.join(" "),
          summary: "改动范围 " + scope.files.length + " 个文件",
          refs: [marker, ...scope.files.map((file) => "file:" + file)],
        });
      }
    } catch {
      /* 范围写不进黑板不该挡住派活本身：这时 QA 退回只判证据，不判越界。 */
    }
  }

  const started: string[] = [];
  for (const target of dispatchTargets) {
    const key = input.entry.seq + ":" + target.seat;
    /**
     * 派过就不再派同一件事。同名在跑（running）只挡「同一句话派两次」；
     * 这里额外用交付 ref 判重：上一轮已经收口过的活，同一席位再被别的原因
     * 触发一次也不该重跑（重跑一次就是一次完整的模型 + 工具开销）。
     */
    if (done.has(key) || running.has(target.name)) continue;
    if (input.handledRefs?.has(deliveryRefFor(target.seat)) && !input.force) continue;
    done.add(key);
    if (serialQueue) {
      /* 入队即"已安排"：这一单由常驻席位稍后消费，不再另起进程（省一次冷启动）。 */
      const outcome = serialQueue.enqueue({
        sessionId: input.sessionId,
        seat: target.seat,
        task: target.task,
        files: scope.files,
        name: target.name,
        cwd,
      });
      if (outcome === "accepted") started.push(target.name);
      else noteFailure(input.sessionId, target, outcome === "duplicate" ? "这句话已经在队列里了" : "队列已关闭");
      continue;
    }
    try {
      const spawn = input.spawn ?? spawnSubagent;
      await spawn({
        name: target.name,
        task: target.task,
        cwd,
        parentSessionId: input.sessionId,
        /**
         * 每个写代码的席位一棵自己的 worktree（人在方案里选的 3b）。
         *
         * 以前这里不传，靠 spawnSubagent 内部按「子 Agent 有没有写工具」去推；
         * 推导的默认值改一次，四个席位就会同时落到父 checkout 上互相覆盖，而且
         * 没有任何地方能看出这件事发生过。派活侧显式声明：会改文件的席位隔离，
         * 只读席位（qa / ops）不隔离 —— 它们本来就不写，多开一棵树只是多一个要回收的目录。
         */
        isolate: WRITE_SEATS.has(target.seat) ? "worktree" : "shared",
      });
      started.push(target.name);
      /* 「接手」是最便宜的活性信号：派出去就写，失败也不影响派活本身。 */
      noteCrewStatus(cwd, target.name, statusLine("working", "接手 " + (input.entry.summary || input.entry.text)));
      /* 自动流转计跳：只有真拉起了才加，失败重试不该提前吃掉额度。 */
      if (auto.length > 0) flowHops.set(input.sessionId, (flowHops.get(input.sessionId) ?? 0) + 1);
    } catch (error) {
      /* 失败允许重试：同一 seq 下次还能派，否则一次网络抖动就永久丢活。 */
      done.delete(key);
      noteFailure(input.sessionId, target, error instanceof Error ? error.message : String(error));
    }
  }
  return started;
}

/**
 * 锁挡住派活时给的说明。null = 放行。
 *
 * 判据（放行哪四种情况）只有一份，在 lib/collab/session-health.ts 的 sessionLockBlock；
 * 这里只负责把理由接上派活这一层的后果。同一个 Host 进程里的两个会话 pid 相同，
 * 只比 pid 会互相放行，所以必须把 sessionId 一起交过去。
 */
function sessionLockNote(cwd: string | null | undefined, sessionId?: string | null): string | null {
  if (!cwd) return null;
  const holder = readSessionLock(cwd);
  const block = sessionLockBlock(holder, {
    pid: process.pid,
    sessionId: sessionId ?? null,
    holderAlive: holder ? pidAlive(holder.pid) : false,
  });
  if (!block) return null;
  return block + "：先让那边收工再派。两个会话同时派 agent 改同一批文件是不可回滚的混写。";
}

/** 状态行只写一行、只写一眼能看完的长度：超长正文属于黑板记录，不属于状态行。 */
function statusLine(prefix: string, text: string): string {
  const one = String(text ?? "").replace(/\s+/g, " ").trim();
  const clipped = one.length > 60 ? one.slice(0, 59) + "…" : one;
  return clipped.length > 0 ? prefix + ": " + clipped : prefix + ":";
}

/**
 * worker 状态行写失败只 warn。
 *
 * 状态行是**附加信息**：它写不进去（工作区只读、磁盘满）不该把一次已经判定通过的派活退回去。
 */
function noteCrewStatus(cwd: string | null | undefined, agentId: string, line: string): void {
  if (!cwd) return;
  const written = appendCrewStatus({ cwd, agentId, line });
  if (!written.ok) console.warn("[crew-status] " + agentId + " 状态行没写成：" + (written.reason ?? "未知原因"));
}

export function resetBoardDispatchForTest(): void {
  spawned.clear();
  flowHops.clear();
  for (const queue of seatQueues.values()) queue.close();
  seatQueues.clear();
}

/** 当前父会话已走几跳（面板 / 调试可读；到 MAX_FLOW_HOPS 就停）。 */
export function flowHopsFor(sessionId: string): number {
  return flowHops.get(sessionId) ?? 0;
}

export { MAX_FLOW_HOPS };
