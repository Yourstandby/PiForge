/**
 * 目标 → 派工：人只写一句目标，谁来做由研判层判断（无人值守的那一半）。
 *
 * 现状缺口（上一版值守员只补了一半）：值守员能拉起**人已经点名**的派活
 * （@Coder / assign:ui），但"我提一个任务，我的团队按目标去实现"缺的就是
 * 「判断该给谁、给它什么任务书」这一步 —— 没有人写 assign: 的话，板上什么都没有。
 *
 * 这里的做法刻意保守：
 *   1. **只认人的目标**：author.role 必须是 user，且正文里**没有**显式点名席位
 *      （点名的那条归 pendingSeatSpawns，走了另一条路，不能被这里重复派一次）；
 *   2. **模型只说结论**：它是路由员，不是执行者；输出一个 JSON；
 *   3. **不可读/unavailable 不派工、也不写板**：只记一条日志 —— 研判失败不该在板上
 *      留下一条人看不懂的记录，也不该把"没判断出来"当成"派活成功"；
 *   4. **幂等靠黑板自己**：派工写成一条 `assign:<seat>` 记录（作者是值守员，
 *      role=parent → 走 hostDispatchesIt 那条路，面板不会再补一手），
 *      再由值守员自己（或面板）按常规路径拉起席位。不另建一套账本。
 *
 * 于是"提目标 → 派工 → 拉起 → 回报"这一整条链路上，只有研判这一步是新代码。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import { parseSeatAssignment } from "../lib/collab/assign.ts";
import { TEAM_SEATS, findSeat, type TeamSeat } from "../lib/collab/team.ts";
import { REASONS } from "../packages/superagent-core/src/core/index.ts";
import { seatTargetOf } from "../lib/collab/seat-spawn.ts";
import { parseAssessment } from "./superagent/assessor.ts";

/** 研判的 reason 可能是一个 Reason 码，也可能是一句话：日志与板上一律显示成人话。 */
function reasonText(reason: string | { code?: string } | undefined): string {
  if (typeof reason === "string") return reason;
  const code = reason?.code;
  if (!code) return "";
  return REASONS[code as keyof typeof REASONS] ?? code;
}

/** 目标记录上挂的 ref：人自己贴的、或研判层认下来的，都带它才参与派工。 */
export const GOAL_REF = "goal";

/** 研判层已经把这条目标处理过（不论结论），挡重复调用模型。 */
export const GOAL_ASSESSED_REF = "goal:assessed";

/** 派工记录的 refs 前缀：与 parseSeatAssignment 完全同一套写法。 */
export const assignRef = (seatId: string): string => "assign:" + seatId;

export interface RouteGoalDeps {
  /** 一次文本补全（生产是 createTextComplete 包的短会话）。 */
  complete: (prompt: string) => Promise<string>;
  /** 席位表：缺省用 TEAM_SEATS（项目可能有 .pi/collab/seat-config.json 覆盖，由调用方给）。 */
  seats?: readonly TeamSeat[];
  log?: (message: string) => void;
  /** 一次最多研判几条目标（防止一次打开旧板就发几十次模型调用）。 */
  limit?: number;
}

/** 一条该被研判的目标：人写的、带 goal ref 或明显是"提任务"的一句话、且没被研判过。 */
export interface GoalEntry {
  seq: number;
  text: string;
}

/**
 * 挑出这一轮流要研判的目标。
 *
 * 判据：
 *   - 作者是人（role=user）；
 *   - 已经带着 assign:<seat> 的不算（那是已点名的派活，不是"我只说目标"）；
 *   - 已经有 `goal:assessed` 的不算（研判过一次就不再调模型，哪怕结论是 ignore）；
 *   - 正文里显式点了席位名的不算（seatTargetOf 认得出来的走另一条路）。
 */
export function pendingGoals(board: readonly BoardEntry[], limit = 3): GoalEntry[] {
  const out: GoalEntry[] = [];
  for (const entry of board) {
    if ((entry.author.role ?? "") !== "user") continue;
    const refs = (entry.refs ?? []).map((ref) => ref.trim());
    if (refs.includes(GOAL_ASSESSED_REF)) continue;
    if (refs.some((ref) => /^assign:(?:seat:)?/i.test(ref))) continue;
    /* 人已经点名了席位：交给 pendingSeatSpawns，别再研判一遍把它派成第二个席位。 */
    if (parseSeatAssignment(entry) || seatTargetOf(entry.text)) continue;
    /* 只认"提任务"的正文：一句抱怨/一句话汇报不该触发派工。太短的先放过，
       由人按「派活」按钮或写 goal ref 明确意图。 */
    const text = entry.text.trim();
    const explicit = refs.includes(GOAL_REF);
    if (!explicit && text.length < MIN_GOAL_CHARS) continue;
    out.push({ seq: entry.seq, text });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 多短算"不是目标"。
 *
 * 中文一句完整需求（"把协作页的任务流按状态分组"）也有 14 个字；比这短的
 * 多是"好"、"收到"、"再看一遍"这类对话，研判只会浪费一次模型调用。
 */
const MIN_GOAL_CHARS = 12;

/** 研判提示词：路由员视角，只出结论。 */
export function buildRoutePrompt(goal: string, seats: readonly TeamSeat[]): string {
  const roster = seats.map((seat) => `- ${seat.id}（${seat.name}）：${seat.role}`).join("\n");
  return [
    "你是这个项目的工作台调度员。下面是用户提出的一条目标，请判断该派给哪个席位去做。",
    "",
    "## 席位",
    roster || "（没有席位表：一律拒绝）",
    "",
    "## 目标",
    goal.slice(0, 1_500),
    "",
    "## 输出",
    "只输出一个 JSON 对象，不要解释、不要 markdown 代码块：",
    '{"kind":"accept","name":"席位 id","title":"一句话任务书：做什么 + 验收标准","scope":"允许改动的范围（文件或模块）","reason":"为什么交给它"}',
    '{"kind":"ignore","reason":"不该派活（只是聊天/信息不足）"}',
    "拿不准就 ignore；不要臆测需求；不要输出任何执行动作。",
  ].join("\n");
}

/** 研判结论。 */
export type RouteDecision =
  | { kind: "assign"; seatId: string; seatName: string; task: string; scope: string; reason: string }
  | { kind: "skip"; reason: string };

/** 解析模型的回答：认不出就 skip（不抛、不猜）。 */
export function parseRoute(text: string, seats: readonly TeamSeat[]): RouteDecision {
  const outcome = parseAssessment(text);
  /* 复用 superagent 的 JSON 提取与容忍度：它已经把"抓不到 JSON / 字段缺失"分好类了。
     这里只多认一个 seat 字段；kind=accept 是我们给提示词的形状。 */
  if (outcome.kind !== "accept") {
    return { kind: "skip", reason: outcome.kind === "ignore" ? reasonText(outcome.reason) : "模型没有给出可路由的结论" };
  }
  const id = (outcome.name ?? "").trim().toLowerCase();
  if (!id || id === "none") return { kind: "skip", reason: reasonText(outcome.reason) || "研判认为不该派活" };
  const seat = seats.find((row) => row.id === id) ?? findSeat(id);
  if (!seat) return { kind: "skip", reason: "研判给的席位认不出来：" + id };
  /* 任务书取 title（做什么 + 验收标准），补一句 note（若有）。scope 单独带回，写进派工正文。 */
  const task = [outcome.title.trim(), (outcome.note ?? "").trim()].filter(Boolean).join(" —— ");
  const scope = (outcome.scope ?? "").trim();
  return task
    ? { kind: "assign", seatId: seat.id, seatName: seat.name, task, scope, reason: reasonText(outcome.reason) }
    : { kind: "skip", reason: "研判没给任务书" };
}

/**
 * 研判一条目标，返回要写进黑板的那条派工（或 null）。
 *
 * 纯函数式：不写板、不管幂等 —— 写板由调用方（值守员）做，这样测试里不必造黑板。
 */
export async function routeGoal(deps: RouteGoalDeps, goal: GoalEntry): Promise<RouteDecision> {
  const seats = deps.seats ?? TEAM_SEATS;
  let text: string;
  try {
    text = await deps.complete(buildRoutePrompt(goal.text, seats));
  } catch (error) {
    deps.log?.(`[goal] 研判失败 #${goal.seq}：${error instanceof Error ? error.message : String(error)}`);
    /* 模型挂了不写 `goal:assessed`：下一轮还会再试一次。写下去就等于
       "这条目标永远不算数了"，而人并不知道。 */
    return { kind: "skip", reason: "模型调用失败" };
  }
  const decision = parseRoute(text, seats);
  deps.log?.(`[goal] #${goal.seq} → ${decision.kind === "assign" ? decision.seatId : "skip（" + decision.reason + "）"}`);
  return decision;
}

/**
 * 派工记录的正文。
 *
 * 为什么把研判理由写进正文：人要在板上看懂"为什么这活归 UI"。
 * 为什么任务书单独一行前缀：面板的 seatBriefing 会拿整段正文拼任务书，
 * 多一行理由无妨，但任务书本身要排在前面，不能让理由把它挤成第二段。
 */
export function assignText(decision: Extract<RouteDecision, { kind: "assign" }>): string {
  const lines = [decision.task];
  if (decision.scope) lines.push("范围：" + decision.scope);
  lines.push(``, `（调度：交给 ${decision.seatName}，理由：${decision.reason}）`);
  return lines.join("\n");
}
