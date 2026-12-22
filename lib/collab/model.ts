/**
 * 协作工作台：把真实数据压成一份可渲染的视图模型。
 *
 * 面板不直接吃后端契约（board / subagents / fleet），也不自己再算一遍状态：
 * 状态色、进度、总线连线、放行 gate 都在这里派生一次，两个栏位读同一份结果。
 *
 * 只使用有来源的字段。设计稿里的「授权面 / 招募名额 / 交付清单勾选」在当前
 * 契约里没有落点，这里不编造 —— 宁可少一块面板，也不要一个假按钮。
 */
import type { BoardAssignment, BoardAttachment, BoardEntry, BoardKind, BoardRole } from "@contract/domains/board";
import type { HerdrAgentView } from "@contract/domains/herdr";
import type {
  SubagentPoolBudget,
  SubagentThoughtView,
  SubagentView,
  SubagentToolCallView,
  VerificationTone,
} from "@contract/domains/subagents";
/* 必须是运行时的相对导入：@contract/* 只有 tsconfig 里的 paths，
   node --test 直接跑 .ts 时不认别名，写成别名会让整份协作测试起不来。 */
import { verificationTone } from "../../contract/domains/subagents.ts";
import { SESSION_SEAT_NAME } from "./seats.ts";
import { recoverAssignFromText } from "./assign.ts";
import { describeEvidence, isDelivery, unverifiedArtifacts, verifyTone } from "./evidence.ts";
import { foldLeases } from "./lease.ts";
import { isReviewed, reviewFindings } from "./review.ts";
import { TEAM_SEATS } from "./team.ts";
import { openPeopleRequests } from "./people-request.ts";
import { detectStall } from "./stall.ts";
import { countOpenDecisions } from "./decision-key.ts";

export type CollabSeat = "parent" | "subagent" | "fleet";
/** 实时状态：与生命周期正交，归档的节点也可能带着 blocked 状态回去。 */
export type CollabStatus = "working" | "blocked" | "thinking" | "idle";
export type CollabState = "active" | "archived";

export interface CollabAvatar {
  /** public/collab/<illusId>.webp —— 15 张模型拟人立绘，按 id 稳定派生。 */
  illusId: string;
  hue: string;
  /** 本机上传的头像（dataURL）：只在本机生效，不进会话。 */
  dataUrl?: string;
}

/**
 * 派给这一位的预算（Host 下发，见 contract/domains/subagents 的 SubagentBudget）。
 *
 * 界面只做一件事：把它和已用量并排印出来。没有这行数字时，「Working」和
 * 「预算早就见底」在面板上长得一模一样。
 */
export interface CollabAgentBudget {
  contextTokens: number;
  maxTurns: number | null;
  tier?: string;
  usedTokens?: number;
  turns?: number;
}

export interface CollabAgent {
  id: string;
  name: string;
  seat: CollabSeat;
  parentId: string | null;
  depth: number;
  status: CollabStatus;
  state: CollabState;
  task: string;
  startedAt: number;
  endedAt: number | null;
  /** 0–100，只由「工具调用完成比」与「终态」派生，不是猜测的时间进度。 */
  progress: number;
  turns: number;
  /** 预算 + 已用量；缺 = 占位席位 / 老数据 / 主 Agent。 */
  budget?: CollabAgentBudget;
  /**
   * 最近一次「真的动了」的时刻（新工具调用 / 落定一轮思考）。
   *
   * 为什么必须有它：状态条原来拿 startedAt 当心跳，算出的是「本轮已跑多久」，
   * 一轮跑满 90s 就被判成停滞 —— 而且每帧都在涨，红点永远撤不掉，最后印出
   * 「4990h55m 可能卡住」这种不可能存在的时长。停滞只能由「多久没动」得出。
   */
  lastActiveAt: number;
  verified: boolean;
  unverified: boolean;
  /**
   * 三态结论：passed / failed / unproven（unproven = 没东西可测或没留下证据）。
   *
   * 界面只读它决定绿/红/灰 —— 不再各自拿 verified + required 再推一遍：
   * 推岔一次就是「准入检查说通过、席位抽屉说未通过」，而那个红色没人能清掉。
   */
  verificationTone?: VerificationTone;
  /**
   * 这一位是否**本来就有校验义务**：Host 的 checkSubagentVerification 真的看到了
   * 测试/构建/类型检查的**结论**（通过或失败）时为 true。
   *
   * false = 没东西可测（只读调研、纯样式改动）；缺省 = 旧版本写下的记录，没有这个字段。
   * 两种都不进 gate，也不让卡片变红：只有 true 才算阻塞证据 —— 见 verifyBlocking 与
   * gate 段落的注释。
   */
  verificationRequired?: boolean;
  /**
   * 为什么判成未通过（Host 的 reason 原文）。
   *
   * 只有 unverified 才有值，且只在 gate 催办里用到：只印「某席位未通过校验」时，
   * 人还得点进那个席位才知道差什么证据 —— 而现在 gate 那一行本身就该说出下一步。
   */
  verificationReason?: string;
  error?: string;
  toolTotal: number;
  toolDone: number;
  sessionId: string;
  /** 会话身份（标题或 id 前 8 位）：名字固定之后，靠它在多对话之间区分同名席位。 */
  sessionLabel?: string;
  avatar: CollabAvatar;
  children: string[];
  /** 默认团队的席位占位：不是真实 Agent，不参与计数/流水/gate。 */
  placeholder?: boolean;
  /**
   * 这一位的身份，构建时定死，界面不再靠 id 前缀去猜：
   *   parent   — 主 Agent（Director）
   *   seat     — 内置团队的占位席位（Coder / UI / QA / Ops，还没被谁占用）
   *   resident — 常驻子 Agent（Host 标记 resident，不随一轮结束淘汰）
   *   temp     — 临时招募的子 Agent（跑完即终态）
   *   fleet    — 外部常驻 worker
   *
   * 为什么要有它：原先只能靠 `id.startsWith("seat:")` + placeholder 隐式推断，
   * 于是「5 个席位，1 个在跑」把 4 张从未启动的空位和真实招募混成一个数 ——
   * 每个 UI 各猜一次，猜法还都不一样。
   */
  kind?: AgentKind;
  /** 席位职责（副标题），只有默认席位带。 */
  role?: string;
  /** 交接标签：子卡左侧那行小字（spec / brief / impl / gate / recruit）。 */
  inbound?: string;
  /** 席位固定能力（CAP_POOL id）：默认席位一入场就带着这些授权。 */
  capIds?: readonly string[];
  /**
   * 钉住保留：只有它为 true 的终态记录不受自动回收（明细不会被 trim 掉）。
   * 来源是 Host 的 SubagentView.resident；面板开关写回去。缺省 = 可淘汰。
   */
  resident?: boolean;
  /** 已回收：明细（工具调用/思考/输出尾巴）已经放掉，只剩结论。 */
  reclaimed?: boolean;
}

export type StreamTone = "ok" | "fail" | "running" | "info";

export interface CollabStreamItem {
  id: string;
  at: number;
  kind: "board" | "tool" | "recruit";
  authorId: string;
  authorName: string;
  role: BoardRole;
  boardKind?: BoardKind;
  /** 正文：黑板是原文，工具是一行命令摘要。 */
  text: string;
  /** 这一条是「进行中」的半截正文：渲染层加光标，落定后由正式条目接管。 */
  streaming?: boolean;
  /** 一句话汇报（黑板写过就用它，否则渲染层从 text 截）。 */
  summary?: string;
  /** 全文：抽屉里展开看（黑板 detail，工具结果摘录）。 */
  detail?: string;
  /** 工具结果摘录：左栏把它画成终端块。 */
  output?: string;
  /** 思考卡：一段推理正文 + 该轮用量（缺省 = 这条不是思考行）。 */
  /**
   * 思考项：turn / tokens / cost 之外补 ms（这段思考自己的耗时）。
   *
   * 少了它，同一列流水里工具行都带时长、思考行不带，读下来像"时间在这里断了"。
   */
  thought?: { thinking: string; tokens?: number; cost?: number; costCurrency?: "USD" | "CNY"; turn?: number; ms?: number };
  /** 工具耗时（毫秒）：有 startedAt/endedAt 才有，运行中向上长。 */
  durationMs?: number;
  /**
   * 交证（黑板记录才有）：commit / verify 的折叠结论。
   *
   * 三档而不是两档：none = 改了但没验（假完成的主要来源），ok = 验过且通过，
   * fail = 验过但红了（**真阻塞**，比没验过更该被看见）。判据见 evidence.ts。
   */
  evidence?: EvidenceBadge;
  /**
   * 这条属于该 Agent 的第几轮。
   *
   * 协作栏默认只给「每轮一行」：一轮里的工具调用不再各自成行，而是收进同一个折叠组。
   * 靠轮次而不是靠时间窗口来收 —— 时间窗口会把跨轮的连续调用误并成一组，人点开只看到
   * 一堆跨轮的面板，看不出"这一轮干了什么"。
   */
  turn?: number;
  tone: StreamTone;
  refs?: readonly string[];
  /** 派活明细：谁做什么。有它时正文下面画卡片，读者不必从散文里解析分工。 */
  assign?: readonly BoardAssignment[];
  /** 人贴在对话框里的图片/文件（只存路径）：正文不带内容，缩略图在渲染层取。 */
  attachments?: readonly BoardAttachment[];
  /** 黑板 seq（只有黑板记录有）：回执归并要按它找"这条在复述谁"。 */
  seq?: number;
  /**
   * 这条是派活回执，已并入 seq 指向的那条派活。
   *
   * 渲染层见到它就只画一行「已并入派活 #N」，不再重复正文 —— 否则同一条派活在流里
   * 出现三遍（派活正文 / assign 行 / 「已派给 Coder（黑板 #11）」），信息熵成了 1/3。
   */
  mergedInto?: number;
}

export interface StreamGroup {
  key: string;
  authorId: string;
  authorName: string;
  role: BoardRole;
  at: number;
  items: CollabStreamItem[];
}

/**
 * `verify` 是「子 Agent 自己过没过校验」，`reviewed` 是「交付有没有第二个人看过」
 * —— 两个不同的问题，别混成一个 id。
 */
export type GateConditionId = "verify" | "reviewed" | "deliver" | "quiet" | "idle" | "audit" | "stall";

export interface CollabGateCondition {
  id: GateConditionId;
  pass: boolean;
  /** 计数或原因的机器可读片段，文案由组件按 i18n 拼。 */
  value: string;
}

export interface CollabGate {
  state: "open" | "blocked";
  conditions: CollabGateCondition[];
  /** 未通过的条件 id，按条件顺序；gate 卡直接照它写「阻塞于」。 */
  blockedBy: GateConditionId[];
  /** 黑板上已发出的指令条数（claim / assign / @席位 / task）。0 = 这一轮还没开工。 */
  dispatches?: number;
  /**
   * 已通过的条件条数。默认折叠时靠它写「其余 N 条已通过」，省得点开才知道绿了几条。
   * 可选：老调用方不传时组件自己数。
   */
  passed?: number;
}

export type AgentKind = "parent" | "seat" | "resident" | "temp" | "fleet";

/** 判断身份：显式 kind 优先，老数据（没有 kind）按 id / placeholder 回退。 */
export function agentKindOf(agent: CollabAgent): AgentKind {
  if (agent.kind) return agent.kind;
  if (agent.placeholder) return "seat";
  if (agent.seat === "fleet") return "fleet";
  if (agent.resident) return "resident";
  if (agent.seat === "parent" || agent.parentId === null) return "parent";
  return "temp";
}

/** 按身份点数：「4 个常驻 · 2 个临时」——占位席位再也不能冒充在跑的 Agent。 */
export function seatKindCounts(agents: readonly CollabAgent[]): Record<AgentKind, number> {
  const counts: Record<AgentKind, number> = { parent: 0, seat: 0, resident: 0, temp: 0, fleet: 0 };
  for (const agent of agents) counts[agentKindOf(agent)] += 1;
  return counts;
}

export interface CollabCounts {
  total: number;
  active: number;
  archived: number;
  working: number;
  blocked: number;
  unverified: number;
}

/**
 * 显示层的「有几个人在跑」：把主 Agent 算进去。
 *
 * counts 全部由 children 生成，主 Agent 只存在于 agents[0]（见 buildView 的
 * agents[0] 注释），所以每一处想报「几个人在跑」都得自己加一。加法散在两处
 * 必然漂移：任务流板头加了、左上状态行与「在跑/席位」没加 —— 左栏在喷 token、
 * 顶上却写「0 个 Agent · 0 执行中」，看起来像两栏没接上。
 *
 * 只给显示用。gate 的 idle 条件不走它：准入看的是子级有没有停，主 Agent
 * 正在说话不该把自己卡住。
 */
export function liveCounts(view: {
  agents: readonly CollabAgent[];
  counts: CollabCounts;
}): { total: number; active: number; working: number } {
  const present = view.agents[0] ? 1 : 0;
  const parentLive = view.agents[0]?.status === "working" ? 1 : 0;
  return {
    /* 分母也要算主 Agent：分子加了、分母不加，「在跑/总数」会印成 1/0。 */
    total: view.counts.total + present,
    active: view.counts.active + parentLive,
    working: view.counts.working + parentLive,
  };
}

export interface CollabHandoff {
  from: string;
  to: string;
}

/** 交付清单的一行：`task:<id>` 声明，同 ref 的 artifact 收口。 */
export interface CollabTask {
  id: string;
  label: string;
  done: boolean;
  /** 超时/放弃的任务：面板画删除线，而不是一直挂着一个永远不完成的待办。 */
  dropped?: boolean;
}

export type CapKind = "skill" | "mcp";

/**
 * 单个 Agent 的能力面条目。
 *
 * 来源是黑板上的 `grant` 记录，ref 约定：
 *   `cap:<agentId>:<skill|mcp>:<capId>`        授予
 *   `cap:<agentId>:<skill|mcp>:<capId>` + `revoke`  撤销
 * 只追加：同一个 key 以最后一条为准，撤销是"再写一条"，不是删行。
 */
export interface CollabCap {
  agentId: string;
  kind: CapKind;
  id: string;
  label: string;
  granted: boolean;
}

/**
 * 能力池：设计稿里「可接入」的那一列。
 *
 * 声明（这个席位能拥有什么）与授权（这个 Agent 现在拿到了什么）是两件事：池子是
 * 声明，黑板 grant 记录是授权。requiresGate 的项在 gate 未放行时显示为 gated。
 */
export interface CollabCapDecl {
  id: string;
  kind: CapKind;
  label: string;
  scope: string;
  calls: number;
  requiresGate?: boolean;
}

export const CAP_LABELS: readonly CollabCapDecl[] = [
  { id: "ts-refactor", kind: "skill", label: "TypeScript 重构", scope: "repo", calls: 0 },
  { id: "playwright", kind: "skill", label: "浏览器验收", scope: "e2e", calls: 0 },
  { id: "git-flow", kind: "skill", label: "分支与提交", scope: "repo", calls: 0 },
  { id: "sql-tune", kind: "skill", label: "查询调优", scope: "db", calls: 0 },
  { id: "github", kind: "mcp", label: "GitHub MCP", scope: "issues / PR", calls: 0 },
  { id: "filesystem", kind: "mcp", label: "本地文件 MCP", scope: "workspace", calls: 0 },
  { id: "sentry", kind: "mcp", label: "Sentry MCP", scope: "errors", calls: 0 },
  { id: "postgres", kind: "mcp", label: "Postgres MCP", scope: "read-only", calls: 0 },
];

/**
 * 把真清单（这台机器上装了什么）翻译成面板用的声明。
 *
 * 去重按 kind:id：同名 skill 与 MCP server 是两样东西，不能互相顶掉。
 * 真清单里没有的一律不出现 —— 所谓“可选”必须等于“装得上”。
 */
export function capsFromInstalled(
  installed: readonly { id: string; kind: "mcp" | "skill"; label?: string }[],
): CollabCapDecl[] {
  const seen = new Set<string>();
  const out: CollabCapDecl[] = [];
  for (const item of installed) {
    const id = String(item.id ?? "").trim();
    if (id.length === 0 || seen.has(item.kind + ":" + id)) continue;
    seen.add(item.kind + ":" + id);
    const known = CAP_LABELS.find((decl) => decl.id === id && decl.kind === item.kind);
    /**
     * scope 里写清种类：同一个真 id 既可能是 MCP server 也可能是 skill，两个条目同名时
     * 人分不清（截图里就是两条一模一样的 fast-anything：一条 MCP、一条 skill）。
     * 不往 label 里加前缀 —— 卡片与抽屉的按钮宽度按名字算，加前缀会把名字挤没。
     */
    const kindScope = item.kind === "mcp" ? "MCP" : "skill";
    out.push(
      known
        ? { ...known, scope: kindScope + " · " + known.scope }
        : { id, kind: item.kind, label: item.label ?? id, scope: kindScope, calls: 0 },
    );
  }
  return out;
}

/** 每个席位默认声明哪些能力：新招的 Agent 一入场就有可编辑的能力面。 */
export const SEAT_CAP_DECL: Record<CollabSeat, readonly string[]> = {
  parent: [],
  subagent: [],
  fleet: [],
};

export type CapState = "on" | "revoked" | "gated" | "pending" | "suspended";

/** 能力行的显示状态：授权、撤销、受 gate 约束、待批、归档挂起。 */
export function capStateOf(agent: CollabAgent, cap: CollabCap, gate: CollabGate): CapState {
  if (!cap.granted) return "revoked";
  if (agent.state === "archived") return "suspended";
  const decl = CAP_LABELS.find((item) => item.id === cap.id && item.kind === cap.kind);
  if (decl?.requiresGate && gate.state !== "open") return "gated";
  return "on";
}

/** 席位声明落到具体 Agent：没有授权记录时用它兜底，卡片/抽屉不会空着。 */
export function defaultCaps(seat: CollabSeat, agentId: string): CollabCap[] {
  return SEAT_CAP_DECL[seat].flatMap((id) => {
    const decl = CAP_LABELS.find((item) => item.id === id);
    return decl ? [{ agentId, kind: decl.kind, id: decl.id, label: decl.label, granted: true }] : [];
  });
}

/**
 * 池子里还没被这个 Agent 接入的项（设计稿的 cap-pool）。
 *
 * 不再截 3 个：卡片上「还可以接入」原本只露 3 个，其余能力（github / postgres / sentry）
 * 要先把已有的撤掉才轮得到 —— 看起来像"这个项目只能这三项"，实际池子有 8 个。
 * 这是抽屉里的清单，不是首页 KPI，铺开比藏起来有用。顺序仍按 CAP_POOL 声明。 */
/**
 * 池子里剩下的项：只从真清单里挑（installed），并去掉这个 Agent 已经接上的。
 *
 * 池子的来源必须是“这台机器装了哪些”，不是一张常量表：否则装没装都在里面，
 * 点下去只是黑板上多一条 grant 记录。
 */
/**
 * 去重：同一个 (kind, id) 只能出现一次。
 *
 * 为什么必须去重：授权一次会同时落两处 —— 黑板上那条 grant（view.caps）与组件里的乐观
 * 状态（extraCaps），两边合起来就成两条一模一样的「ui-ux-pro-max」。截图里「本机技能 2/2」
 * 实际只有一项，就是这条重复被算了两遍。板上的记录优先（它是持久事实），乐观态只补空缺。
 */
export function dedupeCaps(caps: readonly CollabCap[]): CollabCap[] {
  const seen = new Set<string>();
  const out: CollabCap[] = [];
  for (const cap of caps) {
    const key = cap.kind + ":" + cap.id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cap);
  }
  return out;
}

/** 这个 Agent 还没接上的项：同一 (kind,id) 已经接上就不再进池子。 */
export function capPoolFor(caps: readonly CollabCap[], installed: readonly CollabCapDecl[]): CollabCapDecl[] {
  return installed.filter((decl) => !caps.some((cap) => cap.id === decl.id && cap.kind === decl.kind));
}

export interface CollabStats {
  /** 黑板上出现过的不同文件锚点数。 */
  files: number;
  /** 还没人答的提问数。 */
  openQuestions: number;
  /** 失败的工具调用数。 */
  failedTools: number;
}

/**
 * 一条「等人做决定」的信号（渲染层决定文案，模型层只给机器码）。
 *
 * 只收两类**必须人处理**的：租约过期（文件占着没人放）与未验交付。
 * 其余（子 Agent 在跑、提问没答）已经有各自的卡片，不在这里重复。
 */
export interface CollabTriageSignal {
  /**
   * open-question：还挂在板上的提问（没有配套 answer）。
   * 归到模型层而不是组件里算 —— TaskThread 原来用文本比对判「这条问句还没答」，
   * 和 TriageBar 说的不是同一件事，于是条上挂着「等你回话」而卡片里已经没了。
   */
  code: "stalled" | "unverified" | "open-question";
  count: number;
  detail?: string;
}

export interface CollabView {
  /** DFS 序：主 Agent 在前，子级按启动时间排；渲染顺序即数组顺序。 */
  agents: CollabAgent[];
  byId: Record<string, CollabAgent>;
  stream: CollabStreamItem[];
  groups: StreamGroup[];
  handoffs: CollabHandoff[];
  gate: CollabGate;
  counts: CollabCounts;
  stats: CollabStats;
  tasks: CollabTask[];
  /** 按 agentId 分组的授权面。 */
  caps: Record<string, CollabCap[]>;
  /** 等人做决定的两类信号（租约过期 / 未验交付）；空数组 = 没有。 */
  triage: CollabTriageSignal[];
  /** 交付 id → 交证：右栏交付清单与左栏流水共用这一份，别各算一遍。 */
  evidenceByTask: Record<string, EvidenceBadge>;
  /** Gate 已被放行过（黑板上有 gate:released 记录）。刷新不丢。 */
  gateReleased: boolean;
  /**
   * agentId → 被召回次数（黑板上 `recall:<agentId>` 锚点的条数）。
   *
   * 和 gateReleased 同一条规矩：次数是**状态事实**，事实归黑板。组件自己记一个
   * 计数器，刷新就归零 —— 抽屉里「已召回 3 次 · 复用历史上下文」会凭空消失。
   */
  recalls: Record<string, number>;
  /** agentId → 名额已释放（黑板上有 `release:<agentId>` 记录）。刷新不丢。 */
  released: Record<string, boolean>;
  /** 本协作场的 token 账本快照（已用/上限）；缺 = 这场还没有账本。 */
  pool?: SubagentPoolBudget;
}

/** 15 张立绘的主色：立绘脚下的光晕靠它，20px 下认人靠颜色不靠脸。 */
export const ILLUS: ReadonlyArray<{ id: string; hue: string }> = [
  { id: "claude", hue: "#C15F3C" },
  { id: "gpt", hue: "#10A37F" },
  { id: "gemini", hue: "#4285F4" },
  { id: "deepseek", hue: "#4D6BFE" },
  { id: "qwen", hue: "#615CED" },
  { id: "kimi", hue: "#1F2937" },
  { id: "glm", hue: "#0F62FE" },
  { id: "grok", hue: "#111827" },
  { id: "llama", hue: "#0866FF" },
  { id: "mistral", hue: "#FF7000" },
  { id: "minimax", hue: "#E5484D" },
  { id: "seed", hue: "#3B82F6" },
  { id: "wenxin", hue: "#2932E1" },
  { id: "perplexity", hue: "#20808D" },
  { id: "jev", hue: "#6B7280" },
];

export const STATUS_COLOR: Record<CollabStatus, string> = {
  working: "#15803D",
  blocked: "#B45309",
  thinking: "#1D4ED8",
  idle: "#9AA3B0",
};

export const BOARD_KIND_COLOR: Record<BoardKind, string> = {
  claim: "#2F7A55",
  answer: "#2F7A55",
  question: "#9A6B1F",
  artifact: "#4B5563",
  task: "#4F46E5",
  grant: "#0F766E",
  note: "#6B7280",
};

/**
 * 一条黑板记录该画成什么形状：语气块 / 记录行 / 正文。
 *
 * 设计稿里 note 永远是**一行短提示**（.note 是 11.5px 的浅色底块）。把整段答复塞进去
 * 就变成一大块色块，越看越吵 —— 所以超长或带换行的 note 一律降级成正文 .msg-text。
 * 这个判断必须只有一份，否则左栏流水和右栏线程里同一条记录会长成两个样子。
 */
export const NOTE_BLOCK_MAX_CHARS = 60;
/**
 * 交证徽标：只在有话说的时候给（见 boardItem 的 evidence 折叠）。
 *
 * 三档对应三种下一步：ok = 可以放过；none = 补跑校验或找另一个席位复核；
 * fail = 先修红再谈交付。文案给中英两版不现实（模型层没有 i18n 上下文），
 * 所以这里只给稳定机器码 + 极短标签，组件按 tone 决定要显示什么。
 */
export type EvidenceTone = "ok" | "fail" | "none";

export interface EvidenceBadge {
  tone: EvidenceTone;
  /** 一行摘要（`commit ea506b9 · verify ok×1`）。 */
  label: string;
  /** 是否已经被作者之外的人复核过（review:<seat> 锚点）。 */
  reviewed: boolean;
}

const RECORD_KINDS: ReadonlySet<BoardKind> = new Set(["claim", "task", "artifact", "grant"]);

export type BoardItemShape = "note" | "record" | "text";

export function boardItemShape(item: Pick<CollabStreamItem, "boardKind" | "text">): BoardItemShape {
  const kind = item.boardKind ?? "note";
  /* 人说的话也穿同一件壳（引线 + 类型胶囊，note 的胶囊叫「记录」）：短句走 record，
     与 claim / task 同一套判定；长段或带换行才退回正文，免得整段挤进一行块。 */
  if (kind === "note") {
    return item.text.length <= NOTE_BLOCK_MAX_CHARS && !item.text.includes("\n") ? "record" : "text";
  }
  /* claim / task 多是短句，一行 chip + 文本最省地方；一旦写成长段（换行或超长），
     塞进那条灰行就等于把 markdown 全按纯文本显示 —— 退回正文渲染。 */
  if (!RECORD_KINDS.has(kind)) return "text";
  return item.text.length <= NOTE_BLOCK_MAX_CHARS && !item.text.includes("\n") ? "record" : "text";
}

/**
 * 派活回执并进它复述的那条派活。
 *
 * 「正文 / assign 行 / 已派给 Coder（黑板 #11）」是同一件事写三遍，一屏就废了。
 * 归并只认**硬锚点**，三个条件缺一不可：
 *   1. 正文里出现 `#<seq>`，且那个 seq 真的在板上；
 *   2. 它指向的那条确实是派活（带 assign，或 @席位 点名）；
 *   3. 同一个作者，且在被指向的记录之后。
 *
 * 不按句式匹配（"已派给…"）：gate 催办那次就是被句式识别坑掉，一口气拉起 3 个 Coder。
 * 判不出来就不动 —— 多一条记录只是吵，吞掉一条内容是丢事实。
 */
export function mergeReceipts(items: CollabStreamItem[]): void {
  const bySeq = new Map<number, CollabStreamItem>();
  for (const item of items) if (item.seq !== undefined) bySeq.set(item.seq, item);
  for (const item of items) {
    if (item.seq === undefined) continue;
    /* 自己就是派活，或者已经带着结构化明细：这不是回执。 */
    if ((item.assign ?? []).length > 0) continue;
    const match = /#(\d{1,6})/.exec(item.text);
    if (!match) continue;
    const target = bySeq.get(Number(match[1]));
    if (!target || target.seq === undefined || target.seq >= item.seq) continue;
    if (target.authorId !== item.authorId) continue;
    const dispatched = (target.assign ?? []).length > 0 || target.text.trimStart().startsWith("@");
    if (!dispatched) continue;
    item.mergedInto = target.seq;
  }
}

/** 连续的同作者工具调用收成一组（设计稿把 10 条 bash 画成一行 .tool-toggle）。 */
export interface StreamToolGroup {
  key: string;
  items: CollabStreamItem[];
}

export type StreamBlock =
  | { type: "item"; item: CollabStreamItem }
  | { type: "tools"; group: StreamToolGroup };

/** 一次连续活动（一个 Agent 的一轮）里，最多把多少条工具/思考收进同一组。 */
const ACTIVITY_GROUP_MAX = 60;
/** 相邻两条工具调用超过这个间隔就认为换了一轮（工具之间常有几十秒静默）。 */
const ACTIVITY_GAP_MS = 5 * 60_000;

/**
 * 把一个 Agent 的一段连续工具/思考行收成**一组**，正文行（board / recruit）不参与。
 *
 * 目的不是"少显示几行"，而是让协作栏只呈现每轮的两端：
 *   - 开始：Agent 的第一条工具行（带工具名，人一眼知道它在干什么）；
 *   - 结束：最后一条 + 总条数、失败数、耗时（点开才看完整来回）。
 *
 * 和 `groupTools` 的区别：那个按"连续同作者"切，一个跑了一小时的 Agent 会得到
 * 一条几十项的面板；这里再叠加间隔上限，跨轮的会自然断开，点开不会翻到上一轮去。
 * 失败/进行中的组由渲染层自动展开（见 CollabStream），不在这里决定。
 */
/**
 * 工具耗时的显示写法：不到 1s 出毫秒，其上一律一位小数的秒。
 *
 * 逐条工具行（CollabStream）和折起来那一组的总耗时（ToolGroup）共用这一份：
 * 两处各写一份的后果不是「难看」，是慢慢分叉 —— 一边 400ms 写成「0s」、
 * 另一边写成「0.4 s」，同一条链在两个位置说自己跑了多久说得不一样。
 * 0 / 负值 / 缺值都返回 undefined：没跑过的东西不配有耗时。
 */
export function formatToolDuration(durationMs: number | undefined): string | undefined {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) return undefined;
  return durationMs < 1000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1000).toFixed(1)} s`;
}

export function groupActivity(items: readonly CollabStreamItem[]): StreamBlock[] {
  const blocks: StreamBlock[] = [];
  for (const item of items) {
    if (item.kind !== "tool") {
      blocks.push({ type: "item", item });
      continue;
    }
    const last = blocks[blocks.length - 1];
    const prev = last?.type === "tools" ? last.group.items[last.group.items.length - 1] : undefined;
    if (
      prev &&
      last?.type === "tools" &&
      prev.authorId === item.authorId &&
      item.at - prev.at <= ACTIVITY_GAP_MS &&
      last.group.items.length < ACTIVITY_GROUP_MAX
    ) {
      last.group.items.push(item);
      continue;
    }
    blocks.push({ type: "tools", group: { key: item.id, items: [item] } });
  }
  return blocks;
}

/**
 * 按时间顺序把 items 切成「正文条目 / 连续工具组」。
 *
 * 一次 bash 连跑十几条是常态，一行一条会把"这个 Agent 到底说了什么"挤没。
 * 左栏流水与右栏线程共用这一份切分，避免两边合并规则不一致。
 */
export function groupTools(items: readonly CollabStreamItem[]): StreamBlock[] {
  const blocks: StreamBlock[] = [];
  for (const item of items) {
    if (item.kind !== "tool") {
      blocks.push({ type: "item", item });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last?.type === "tools" && last.group.items[0]!.authorId === item.authorId) {
      last.group.items.push(item);
      continue;
    }
    blocks.push({ type: "tools", group: { key: item.id, items: [item] } });
  }
  return blocks;
}

/**
 * 锚点只留尾巴：黑板 refs 里常见 subagent-<uuid> 这种 40 字符的 id，
 * 整串摊在正文下面就是一行噪声，看不出任何有用信息。
 */
export function shortRef(ref: string): string {
  return ref.length <= 28 ? ref : "…" + ref.slice(-16);
}

/**
 * 作者名：Agent 自报的名字可能是 36 位 uuid（`01a249ac-0ff8-769c-8772-a5697a69c167`），
 * 铺在消息头上就是一串随机字符。没有空白的超长串按 id 处理，取前 8 位 —— 和 uuid
 * 的显示习惯一致；带空格的人名/中文名不动（截断人名比截断 id 更糟）。
 */
export function shortName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length <= 18 || /\s/.test(trimmed)) return trimmed;
  return trimmed.slice(0, 8) + "…";
}

/**
 * 给人看的锚点：纯序号（`#4`）是 Agent 自己回溯用的，渲染出来只有一行莫名其妙的
 * 灰字，看着像正文残片。内部锚点不外显，其余照旧。
 */
/**
 * 一条 ref 是不是文件路径。
 *
 * 宁可漏认也不乱认：把 agentId（subagent-9f3a4b2c）当成文件，板头的文件数就会
 * 跟着派活人数涨；漏掉一个没有扩展名的路径只是少算一个，不会误导人。
 */
export function isFileRef(ref: string): boolean {
  const value = ref.trim();
  if (value.length === 0) return false;
  if (/^#\d+$/.test(value)) return false;
  /* 内部锚点：recall:/release:/gate:/task:/batch:/assign: 都是状态事实，不是文件。 */
  if (/^[a-z-]+:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return false;
  /* 路径特征：带分隔符，或带扩展名且不含空白。 */
  if (/[\\/]/.test(value)) return !/\s/.test(value);
  return /\.[a-z0-9]{1,8}$/i.test(value);
}

export function fileRefs(refs: readonly string[] | undefined): string[] {
  return (refs ?? []).filter(isFileRef);
}

/**
 * 视图里出现过的文件：黑板上的路径锚点 + 子 Agent / fleet 实际动过的文件。
 *
 * 第二个来源是这次要修的：子 Agent 的工具调用（bash / edit / write）里带着
 * 真文件路径，那才是"派活之后到底碰了哪些文件"的事实。只看黑板 refs 时，
 * 面板在派活前后显示的是同一组数字 —— 看起来就像右栏没联动。
 */
export function touchedFiles(
  board: readonly BoardEntry[],
  agents: readonly { toolCalls: readonly SubagentToolCallView[] }[],
): string[] {
  const out = new Set<string>(fileRefs(board.flatMap((entry) => entry.refs ?? [])));
  for (const agent of agents) {
    for (const call of agent.toolCalls) {
      for (const ref of call.refs ?? []) {
        if (isFileRef(ref)) out.add(ref.trim());
      }
    }
  }
  return [...out];
}

/**
 * 内部锚点：黑板上的状态事实，不是给人看的引用。
 *
 * 原先这里只滤 `#4` 这种回指，于是 `blocked-missing-scope` / `reason:no-files` /
 * `assign:seat:coder` 全被当成芯片画进流里 —— 出来就是 `blocked-missing-s**`
 * 这种内部词被 ellipsis 截断的样子：人读不懂，机器真值也被截掉了。
 */
const ANCHOR_REF = /^[a-z][a-z-]*:/i;
const ANCHOR_NAMES = new Set(["blocked-missing-scope", "scope-nudge", "gate-fix", "revoke"]);

/**
 * 泳道痕迹（mode:collab / mode:solo）是状态，不是对话。
 *
 * Host 每切一次泳道就往黑板写一条，人来回切几次，对话流就被「进入协作模式 /
 * 退出协作模式」刷满。它仍要留在黑板里（readLane 靠板尾这条 ref 恢复真实泳道），
 * 所以只在**流水渲染**这一层过滤，不动存储。
 */
export function isLaneRef(refs: readonly string[] | undefined): boolean {
  return (refs ?? []).some((ref) => /^mode:(collab|solo)$/.test(ref.trim()));
}

export function visibleRefs(refs: readonly string[] | undefined): string[] {
  return (refs ?? []).filter((ref) => {
    const value = ref.trim();
    if (/^#\d+$/.test(value)) return false;
    if (ANCHOR_NAMES.has(value)) return false;
    /* Windows 路径 `C:/a/b` 也是「字母 + 冒号」，别把真文件当成锚点滤掉。 */
    return !(ANCHOR_REF.test(value) && !/^[a-z]:[\\/]/i.test(value));
  });
}

const SUBAGENT_TERMINAL = new Set(["completed", "failed", "cancelled"]);
const FLEET_TERMINAL = new Set(["stopped", "crashed", "exited"]);

/** 32 位 FNV-1a：同一个 id 永远同一张立绘，刷新/换栏位都不跳脸。 */
function hash32(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function avatarForId(id: string): CollabAvatar {
  const item = ILLUS[hash32(id || "agent") % ILLUS.length]!;
  return { illusId: item.id, hue: item.hue };
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** 工具调用完成比；终态直接 100，免得上限卡在 87% 让卡片看起来永远做不完。 */
function toolProgress(calls: readonly SubagentToolCallView[], terminal: boolean): number {
  if (terminal) return 100;
  if (calls.length === 0) return 0;
  const done = calls.filter((call) => call.status !== "running").length;
  return Math.round((done / calls.length) * 92);
}

/**
 * 这个终局算不算「未通过校验」，也就是该不该红。
 *
 * 判据只有一个：Host 明确标了**有校验义务**（报告里真的出现了测试/构建的通过或失败
 * 结论）而它没通过。以下两种都不该红，缺省一律往「不阻塞」倒：
 *
 *   - 只引用了测试文件、只跑了命令却没贴结果 —— Host 标 required:false（见
 *     agent-host/subagent-verification.ts 的 required 注释）；
 *   - 旧版本写下的归档记录根本没有 required 字段 —— 那是历史毒瘤，不是当下的证据。
 *
 * 为什么必须收窄：归档的 Agent 没有任何接口能删，一旦被永久计入，gate 就永远红在
 * 「全部子 Agent 通过校验」上，人看着红框却没有任何一步能做。宁少报一条，也不留一条
 * 没人能执行的红。卡片状态与 gate 的 verify 条件走同一个判据，不许两处各算一次。
 */
function verifyBlocking(
  verification: { verified?: boolean; required?: boolean; tone?: VerificationTone } | undefined,
): boolean {
  const tone = verificationTone(verification);
  if (tone === "passed" || tone === undefined) return false;
  if (tone === "failed") return true;
  /* unproven 只有「有义务」时才算阻塞证据：自称通过却没留下任何工具证据。 */
  return verification?.required === true;
}

/**
 * 把一组子 Agent 的三态压成父席位的一个：失败优先，其余按「有没有结论」降级。
 *
 * 关键在 unproven 不传染：一位只读调研没跑测试，不该让整个 Director 卡片变红。
 */
function aggregateTone(children: readonly { verified: boolean; verificationTone?: VerificationTone; verificationRequired?: boolean }[]): VerificationTone | undefined {
  if (children.length === 0) return undefined;
  const tones = children.map((child) => child.verificationTone ?? (child.verified ? "passed" : undefined));
  if (tones.some((tone) => tone === "failed")) return "failed";
  if (children.some((child) => child.verificationTone === "unproven" && child.verificationRequired === true)) {
    return "unproven";
  }
  if (tones.some((tone) => tone === undefined)) return undefined;
  if (tones.some((tone) => tone === "unproven")) return "unproven";
  return "passed";
}

function subagentStatus(view: SubagentView): CollabStatus {
  if (view.status === "running") {
    return view.toolCalls.some((call) => call.status === "running") ? "working" : "thinking";
  }
  /**
   * 空转的终局不算阻塞：一轮都没跑（turns=0）或没产出任何工具调用的 completed，
   * 是「派了活但模型回了句话就结束」，不是「做完了却没过校验」。
   * 一律标 blocked 会让节点永久红着，连 gate 也说不清谁在挡 —— 与 cancelled 同理。
   */
  if (view.status === "completed" && view.toolCalls.length === 0) return "idle";
  if (view.status === "completed") return verifyBlocking(view.verification) ? "blocked" : "idle";
  // 人手动停止 = 已收工，不是卡住；否则节点一直红着，gate 也永远说不清谁在挡。
  if (view.status === "cancelled") return "idle";
  return "blocked";
}

function fleetStatus(view: HerdrAgentView): CollabStatus {
  if (view.status === "running" || view.status === "starting" || view.status === "stopping") {
    return view.activity === "working" ? "working" : "thinking";
  }
  if (view.status === "stopped") return "idle";
  /* 崩溃是真事故，与「验没验过」无关，照旧标红。 */
  if (view.status === "crashed") return "blocked";
  return verifyBlocking(view.verification) ? "blocked" : "idle";
}

function aggregateStatus(children: readonly CollabAgent[]): CollabStatus {
  if (children.some((child) => child.status === "blocked")) return "blocked";
  if (children.some((child) => child.status === "working")) return "working";
  if (children.some((child) => child.status === "thinking")) return "thinking";
  return "idle";
}

/**
 * 一位 Agent 最近一次「真的动了」的时刻：工具调用（开始或收尾）与落定轮次里取最大值。
 *
 * 没有单独心跳字段的子 Agent 只能这样推：工具调用之间常有一分钟静默，
 * 但那时工具还在 running，起点时间戳仍然在，不会被误判成停滞。
 * 一个什么都没跑过的新 Agent 退回 startedAt —— 至少时长是真的在走。
 */
function lastActivityAt(
  startedAt: number,
  calls: readonly SubagentToolCallView[],
  thoughts: readonly SubagentThoughtView[] | undefined,
): number {
  let at = Number.isFinite(startedAt) ? startedAt : 0;
  for (const call of calls) {
    if (call.startedAt > at) at = call.startedAt;
    if (call.endedAt !== null && call.endedAt > at) at = call.endedAt;
  }
  for (const thought of thoughts ?? []) {
    if (thought.at > at) at = thought.at;
  }
  return at;
}

/**
 * 工具行 → 流水项。
 *
 * 不收 now：运行中的调用原先用「now」当结束时刻来算耗时，那会让整个 buildView
 * 依赖 now —— 每秒推进一次 now 就等于每秒重算整张图（agents/stream/caps/gate/...），
 * 而里面真正需要随秒变化的只有「读到多长时间」这一处。现在运行中的调用不带耗时，
 * 由渲染层用自己的时钟补（见 CollabStream 的 LiveDuration）。
 */
function toolItem(agent: CollabAgent, call: SubagentToolCallView): CollabStreamItem {
  const tone: StreamTone =
    call.status === "running" ? "running" : call.status === "ok" ? "ok" : "fail";
  /* 只认真正的结束时刻：运行中的调用不给耗时，渲染层用实时时钟补，派生层于是不必知道 now。 */
  const ended = call.endedAt;
  return {
    id: `tool:${agent.id}:${call.id}`,
    at: call.startedAt,
    kind: "tool",
    authorId: agent.id,
    authorName: agent.name,
    role: agent.seat === "parent" ? "parent" : agent.seat === "fleet" ? "fleet" : "subagent",
    text: call.name,
    ...(call.detail ? { detail: call.detail } : {}),
    ...(call.result ? { output: call.result } : {}),
    ...(ended !== null ? { durationMs: Math.max(0, ended - call.startedAt) } : {}),
    tone,
  };
}

/** 一轮思考 → 一条可折叠的思考行（与工具行同一条时间线）。 */
function thoughtItem(agent: CollabAgent, thought: SubagentThoughtView): CollabStreamItem {
  const usage = thought.usage;
  const tokens = usage ? usage.input + usage.cacheRead + usage.output : undefined;
  return {
    id: `think:${agent.id}:${thought.at}:${thought.turn}`,
    at: thought.at,
    kind: "tool",
    authorId: agent.id,
    authorName: agent.name,
    role: agent.seat === "parent" ? "parent" : agent.seat === "fleet" ? "fleet" : "subagent",
    text: "思考过程",
    detail: thought.thinking,
    thought: {
      thinking: thought.thinking,
      turn: thought.turn,
      ...(typeof thought.ms === "number" && thought.ms > 0 ? { ms: thought.ms } : {}),
      ...(typeof tokens === "number" ? { tokens } : {}),
      ...(typeof usage?.cost === "number"
        ? { cost: usage.cost, ...(usage.costCurrency ? { costCurrency: usage.costCurrency } : {}) }
        : {}),
    },
    tone: "info",
  };
}

/** 看起来像 id 而不是人名的串（uuid / session id / 长 hex）。 */

function boardItem(entry: BoardEntry, parentId: string): CollabStreamItem {
  const tone: StreamTone =
    entry.kind === "question" ? "info" : entry.kind === "answer" || entry.kind === "claim" ? "ok" : "info";
  const isParent = entry.author.role === "parent";
  return {
    id: `board:${entry.seq}`,
    seq: entry.seq,
    at: entry.at,
    kind: "board",
    /**
     * 主 Agent 的作者 id 也归一到父节点（`session:<id>`）。
     *
     * 黑板上的主 Agent 有好几种写法：镜像写 `agent:<sessionId>`、board 工具写 scope.id。
     * 名字早就归一了，id 没有 —— 左栏按 id 查 avatarsById 查不到，退回
     * avatarForId(agent:xxx)，右栏 Director 卡用的是 avatarForId(session:xxx)，
     * 同一个 Director 两边两张脸。归一之后头像、选中高亮、点名字跳节点共用一条线。 */
    authorId: isParent ? parentId : entry.author.id,
    /* 主 Agent 恒为 Director（seats.ts 定的规矩）：黑板上的旧记录、别的入口写进来的
       "主 Agent" 或裸会话 id 都是同一个席位。只归一 ID_LIKE 的老写法不够——
       口语名漏过去就会在流里变成「第二个主 Agent」，看着像两个 agent 各答一遍。
       子 Agent 的真名原样保留。 */
    authorName: isParent ? SESSION_SEAT_NAME : entry.author.name,
    role: entry.author.role,
    boardKind: entry.kind,
    text: entry.text,
    ...(entry.summary ? { summary: entry.summary } : {}),
    ...(entry.detail ? { detail: entry.detail } : {}),
    /* 结构化字段优先；旧记录没有，就从散文里回收（拿不准就什么也不给，渲染退回原文）。 */
    ...(() => {
      const assign = entry.assign && entry.assign.length > 0 ? entry.assign : recoverAssignFromText(entry.text);
      return assign.length > 0 ? { assign } : {};
    })(),
    tone,
    ...(entry.refs ? { refs: entry.refs } : {}),
    ...(entry.attachments && entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
    /* 交证只给「有话说」的记录：普通 note 挂个 none 徽标只是噪声。 */
    ...(() => {
      const tone = verifyTone(entry);
      const label = describeEvidence(entry);
      const reviewed = isReviewed(entry);
      /* 什么都没发生（普通 note、没锚点）就不挂徽标：噪声不是信息。 */
      if (tone === "none" && !label && !reviewed) return {};
      return { evidence: { tone, label, reviewed } };
    })(),
  };
}

/**
 * 时间轴排序。
 *
 * 同一毫秒里的先后不能靠 id 字符串：id 形如 `board:12` / `think:<agent>:<at>:<turn>` /
 * `recruit:<id>`，字典序把它们交错成"派活和思考互相插队"，而一轮跑完时又恰好是
 * 最密集的同毫秒写入。所以平手时先按"这句话是不是人/黑板说的"排：人的话在前，
 * 工具与思考在后；再平手才用 id，只为了保证排序稳定（不能有随机跳动）。
 */
const BY_TIME = (left: CollabStreamItem, right: CollabStreamItem): number =>
  left.at - right.at || RANK[left.kind] - RANK[right.kind] || (left.id < right.id ? -1 : 1);

/** 同一毫秒内的阅读顺序：派活/黑板记录（人说话）→ 工具/思考（过程）。 */
const RANK: Record<CollabStreamItem["kind"], number> = { recruit: 0, board: 1, tool: 2 };

/** 同一作者连续 2 分钟内的话并成一组：一个头像 + 多行，避免每行一个气泡。 */
export function groupStream(
  items: readonly CollabStreamItem[],
  gapMs = 120_000,
): StreamGroup[] {
  const groups: StreamGroup[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.authorId === item.authorId && item.at - last.at <= gapMs) {
      last.items.push(item);
      last.at = item.at;
      continue;
    }
    groups.push({
      key: item.id,
      authorId: item.authorId,
      authorName: item.authorName,
      role: item.role,
      at: item.at,
      items: [item],
    });
  }
  return groups;
}


/**
 * 截断只能切「过程」，不能切「结论」。
 *
 * 旧写法 `stream.slice(-limit)` 纯按条数保留末尾：一轮跑完会长出几十条工具行与思考卡，
 * 条数一旦越过 limit，被切掉的恰好是最早那几条 —— 包括这条任务是怎么派出去的（recruit 行）。
 * 表现为「明明已经跑完了，协作里却看不到那条消息」，而 Host 的数据是齐的。
 *
 * 现在：切掉的那一段里如果有派活 / 黑板记录，把它们钉在保留区最前面（最多 20 条），
 * 名额不够就再多挤掉一些过程行 —— 结论永远优先于过程。
 *
 * 为什么要单独抽成函数：之前这段内联在 buildView 里，写错一层括号就会出现「函数体被截在
 * 表达式中间」这种语法错，编译器报的行号还会指到别处；抽出来以后逻辑一眼能读，也测得到。
 */
export function keepTail<T extends { kind: string }>(items: readonly T[], limit: number): T[] {
  if (items.length <= limit) return [...items];
  const tail = items.slice(-limit);
  const cut = items.slice(0, items.length - limit);
  const kept = cut.filter((item) => item.kind === "recruit" || item.kind === "board");
  return kept.length === 0 ? tail : [...kept.slice(-20), ...tail];
}

export interface CollabViewInput {
  sessionId: string;
  sessionTitle?: string;
  /** 本协作场的 token 账本快照；缺 = 还没有账本（还没派过活）。 */
  pool?: SubagentPoolBudget | null;
  subagents: readonly SubagentView[];
  fleet: readonly HerdrAgentView[];
  board: readonly BoardEntry[];
  /** 流里最多留多少条：黑板本身是日志，面板只需要看得见的那一段。 */
  streamLimit?: number;
  /**
   * "现在"的时刻，由调用方注入。
   *
   * 为什么不让派生层自己调 Date.now()：那样同一份输入两次调用会给出不同结果 ——
   * 正在跑的工具耗时会自己往上长，面板却不知道它变了（没有重渲染），于是卡在
   * 某个随机数上；测试里也没法钉死任何与时间相关的行为。这里要的是函数纯度：
   * 同一份 (数据, now) 永远给出同一个视图，刷新由调用方按秒驱动。
   */
  /**
   * 「现在」的时刻，由调用方注入。
   *
   * ⚠️ 它只影响**与时间有关的判定**（进行中调用的时长、租约过期、triage 信号），
   * 不再参与工具行的耗时计算。原因见 toolItem 的注释：把它塞进流水派生之后，
   * 每秒推进一次 now 就等于每秒重算整张图，而面板只需要「时长」那一处变。
   */
  now: number;
  /** 画设计稿里那 4 个默认席位（面板打开；单测/纯数据场景默认关）。 */
  team?: boolean;
  /**
   * Host 推送「这个会话有活进程」。主 Agent 不在子 Agent 名单里，光靠
   * aggregateStatus(children) 永远算不出 working —— 左栏在滚字、右栏还挂着
   * Idle，两栏就断了联动。这里把主 Agent 的真实活跃态接进来。
   */
  parentWorking?: boolean;
  /**
   * 主 Agent 的实时活动（Host 采集的工具/思考）。有它才画得出「Director 正在
   * 跑哪个工具」以及左栏那几行工具；没有就只剩一句汇报。
   */
  parentActivity?: {
    toolCalls?: readonly SubagentToolCallView[];
    thoughts?: readonly SubagentThoughtView[];
    /** 本轮正在输出的末尾一段（Host 每 120ms 节流推）。 */
    streaming?: string;
    /**
     * 上一轮已落定的最后一段正文。
     *
     * Host 在 message_end 就清 streaming —— 半截气泡必须撤，否则会和正式条目
     * 重复。但主 Agent 这一段回答不一定落板（Director 常在回答里直接讲完，
     * 只把一句结论 post 到黑板），一撤就等于把几百字从协作页删掉，人只看到它
     * 闪了一下。这里让它在气泡撤掉后接管：同一段话留在流里，语气转成已落定。
     */
    settledText?: { text: string; at: number; turn?: number };
  } | null;
}

/**
 * 从黑板折叠「等人做决定」的信号。
 *
 * 为什么放在模型层而不是组件里：这两条判定（租约过期、收口没验过）已经有单测，
 * 让组件再算一遍就是第二份真相，迟早和徽标显示的不一致。
 */
/**
 * 交付 id → 交证。右栏交付清单据此显示徽标，和左栏流水用同一份折叠结果。
 *
 * 取**最后一条**收口记录：同一项交付可能重交过，人关心的是最新那次验没验过。
 */
export function evidenceByTask(entries: readonly BoardEntry[]): Record<string, EvidenceBadge> {
  const out: Record<string, EvidenceBadge> = {};
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    if (entry.kind !== "artifact") continue;
    const task = (entry.refs ?? []).map((ref) => ref.trim()).find((ref) => ref.startsWith("task:"));
    if (!task) continue;
    const tone = verifyTone(entry);
    const label = describeEvidence(entry);
    const reviewed = isReviewed(entry);
    if (tone === "none" && !label && !reviewed) continue;
    out[task.slice(5)] = { tone, label, reviewed };
  }
  return out;
}

/**
 * Gate 放行的锚点：`gate:released`。
 *
 * 为什么不用 question/answer：那是「谁问了、谁答了」的对话语义。Gate 放行不是对话，
 * 它是一条**状态事实**（人确认了这批交付可以走）。塞进 answer 里，
 * 面板读不出「当前是否已放行」，只能靠组件自己记一个 useState —— 刷新就丢。
 */
export const GATE_RELEASED_REF = "gate:released";

/** 从黑板折叠「Gate 是否已被放行」：有任意一条带 gate:released 的记录即算。 */
export function gateReleased(entries: readonly BoardEntry[]): boolean {
  return entries.some((entry) => (entry.refs ?? []).some((ref) => ref.trim() === GATE_RELEASED_REF));
}

/**
 * 召回锚点：`recall:<agentId>`。一条记录 = 召回一次，次数就是锚点条数。
 *
 * 同一个道理再写一遍：抽屉里的召回次数原来是组件里的 useState，刷新归零，
 * 而「这位被召回过几次」是人判断它可不可信的依据之一 —— 不能随面板重启蒸发。
 */
export const RECALL_REF_PREFIX = "recall:";
/** 释放名额锚点：`release:<agentId>`。有任意一条 = 已释放（不复用历史上下文）。 */
export const RELEASE_REF_PREFIX = "release:";

export function recallRef(agentId: string): string {
  return RECALL_REF_PREFIX + agentId;
}

export function releaseRef(agentId: string): string {
  return RELEASE_REF_PREFIX + agentId;
}

/** 从黑板折叠「每位被召回了几次」：只数带对应锚点的记录，其余一概不看。 */
export function recallCounts(entries: readonly BoardEntry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of entries) {
    for (const ref of entry.refs ?? []) {
      const value = ref.trim();
      if (!value.startsWith(RECALL_REF_PREFIX)) continue;
      const agentId = value.slice(RECALL_REF_PREFIX.length);
      if (!agentId) continue;
      out[agentId] = (out[agentId] ?? 0) + 1;
    }
  }
  return out;
}

/** 从黑板折叠「哪些名额已释放」：一条锚点即成立，重复记录不会让状态翻回去。 */
export function releasedAgents(entries: readonly BoardEntry[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const entry of entries) {
    for (const ref of entry.refs ?? []) {
      const value = ref.trim();
      if (!value.startsWith(RELEASE_REF_PREFIX)) continue;
      const agentId = value.slice(RELEASE_REF_PREFIX.length);
      if (!agentId) continue;
      out[agentId] = true;
    }
  }
  return out;
}

export function triageSignals(entries: readonly BoardEntry[], now: number): CollabTriageSignal[] {
  const out: CollabTriageSignal[] = [];
  const stalled = foldLeases(entries, now).stalled;
  if (stalled.size > 0) {
    const files = [...stalled.keys()].sort();
    const holders = [...new Set([...stalled.values()].map((lease) => lease.holderName))];
    out.push({
      code: "stalled",
      count: stalled.size,
      detail: files.slice(0, 3).join(", ") + (files.length > 3 ? " +" + (files.length - 3) : "") +
        " ← " + holders.slice(0, 3).join("、"),
    });
  }
  /* 未决提问：一条 answer 只抵消一条 question，按时间顺序配对。 */
  let open = 0;
  let lastQuestion = "";
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    if (entry.kind === "question") {
      open += 1;
      lastQuestion = (entry.summary?.trim() || entry.text.trim()).slice(0, 40);
    } else if (entry.kind === "answer" && open > 0) {
      open -= 1;
    }
  }
  if (open > 0) {
    out.push({ code: "open-question", count: open, detail: lastQuestion });
  }
  const unverified = unverifiedArtifacts(entries);
  if (unverified.length > 0) {
    out.push({
      code: "unverified",
      count: unverified.length,
      detail: unverified.slice(0, 2).map((entry) => entry.summary?.trim() || entry.text.trim().slice(0, 24)).join(" · "),
    });
  }
  return out;
}

export function buildView(input: CollabViewInput): CollabView {
  const { sessionId } = input;
  const children: CollabAgent[] = [];

  for (const view of input.subagents) {
    if (view.parentSessionId !== sessionId) continue;
    const archived = SUBAGENT_TERMINAL.has(view.status);
    const done = view.toolCalls.filter((call) => call.status !== "running").length;
    const tone = verificationTone(view.verification);
    const verified = tone === "passed";
    // 被人停掉的子 Agent 没有可校验的产出，但它不是「未通过校验」的证据 ——
    // 计入 unverified 会让 gate 永久卡死（没有任何接口能删掉已归档的 Agent）。
    const abandoned = view.status === "cancelled";
    children.push({
      id: view.id,
      name: view.name,
      seat: "subagent",
      kind: view.resident ? "resident" : "temp",
      parentId: `session:${sessionId}`,
      depth: 1,
      status: subagentStatus(view),
      state: archived ? "archived" : "active",
      task: view.task,
      startedAt: view.startedAt,
      endedAt: view.endedAt,
      lastActiveAt: lastActivityAt(view.startedAt, view.toolCalls, view.thoughts),
      progress: toolProgress(view.toolCalls, archived),
      turns: view.toolCalls.length,
      ...(view.budget ? { budget: view.budget } : {}),
      verified,
      unverified: archived && !verified && !abandoned,
      ...(tone ? { verificationTone: tone } : {}),
      ...(view.verification?.required !== undefined ? { verificationRequired: view.verification.required } : {}),
      ...(view.verification?.reason ? { verificationReason: view.verification.reason } : {}),
      ...(view.resident ? { resident: true } : {}),
      ...(view.reclaimed ? { reclaimed: true } : {}),
      ...(view.error ? { error: view.error } : {}),
      toolTotal: view.toolCalls.length,
      toolDone: done,
      sessionId,
      avatar: avatarForId(view.id),
      children: [],
    });
  }

  for (const view of input.fleet) {
    if (view.parentSessionId !== sessionId) continue;
    const archived = FLEET_TERMINAL.has(view.status);
    const done = view.toolCalls.filter((call) => call.status !== "running").length;
    const tone = verificationTone(view.verification) ?? (view.verified ? "passed" : undefined);
    const verified = tone === "passed";
    const abandoned = view.status === "stopped";
    children.push({
      id: view.id,
      name: view.name,
      seat: "fleet",
      kind: "fleet",
      parentId: `session:${sessionId}`,
      depth: 1,
      status: fleetStatus(view),
      state: archived ? "archived" : "active",
      task: view.task,
      startedAt: view.startedAt,
      endedAt: view.endedAt ?? view.finishedAt,
      /* fleet 自己有 lastActivityAt（最近一次开始/结束一轮），比子 Agent 更准。 */
      lastActiveAt: Math.max(view.lastActivityAt, lastActivityAt(view.startedAt, view.toolCalls, view.thoughts)),
      progress: toolProgress(view.toolCalls, archived),
      turns: view.turns,
      ...(view.budget ? { budget: view.budget } : {}),
      verified,
      unverified: archived && !verified && !abandoned,
      ...(tone ? { verificationTone: tone } : {}),
      ...(view.verification?.required !== undefined ? { verificationRequired: view.verification.required } : {}),
      ...(view.verification?.reason ? { verificationReason: view.verification.reason } : {}),
      ...(view.error ? { error: view.error } : {}),
      toolTotal: view.toolCalls.length,
      toolDone: done,
      sessionId,
      avatar: avatarForId(view.id),
      children: [],
    });
  }

  children.sort((left, right) => left.startedAt - right.startedAt || (left.id < right.id ? -1 : 1));

  /**
   * 默认席位：设计稿里在场的那几个 worker。它们只是"还没派活的位子"，不制造事实 ——
   * 计数、流水、gate 全部只认真实子 Agent；同名子 Agent 进场即接管席位卡。
   *
   * 上一版把它删了（36210f2 顺手清的，提交说明没提），直接后果是右侧只剩主 Agent +
   * 真实派生，人以为"默认方案没了"。它不拖首帧：纯内存循环，不读盘不发请求。
   */
  const seats: CollabAgent[] = [];
  if (input.team) {
    /**
     * 席位被同名 Agent 接管的本意：真实派生进场后，那张"等待分配任务"的空卡就该消失。
     *
     * 上一版只统计 state === "active" 的：一旦那个子 Agent 跑完归档，占位席位又
     * 重新出现 —— 界面上于是同时挂着「Coder（已归档）」和一张空白的「Coder」，
     * 连 @ 候选里也会出现两个 Coder。归档同样代表"这个人已经存在过"，照样接管。
     */
    const takenNames = new Set(children.map((child) => child.name.toLowerCase()));
    for (const seat of TEAM_SEATS) {
      if (takenNames.has(seat.name.toLowerCase())) continue;
      const id = "seat:" + seat.id;
      seats.push({
        id,
        name: seat.name,
        seat: "subagent",
        /* 关键：这是空位不是 Agent。缺了它，招募名额统计与看板的 real 过滤都会
           把 4 张席位卡当成「4 个在跑的 sub Agent」，按钮永久停在「超阈值」。 */
        placeholder: true,
        kind: "seat",
        parentId: `session:${sessionId}`,
        depth: 1,
        status: "idle",
        state: "active",
        task: seat.task,
        startedAt: 0,
        endedAt: null,
        lastActiveAt: 0,
        progress: 0,
        turns: 0,
        verified: false,
        unverified: false,
        toolTotal: 0,
        toolDone: 0,
        sessionId,
        avatar: avatarForId(id),
        children: [],
      });
    }
  }

  /**
   * 交付清单：黑板声明 `task:<id>`，同 ref 的 artifact 视为交付完成。
   *
   * 分代：黑板是只追加日志，清单原来永不退场 —— 人开了新一批派活，右栏还挂着
   * 上一批已完成的行，看起来像"新任务没开始"。Host 在每批派活的入口写一条
   * `batch:<seq>` 的 task 记录当分界，这里只取**最后一条**分界之后的声明与收口。
   */
  let batchStart = 0;
  for (const entry of input.board) {
    if (entry.kind !== "task") continue;
    for (const ref of entry.refs ?? []) {
      if (ref.startsWith("batch:")) batchStart = Math.max(batchStart, entry.seq);
    }
  }
  /**
   * 交付清单的声明有两个来源，都要认：
   *
   *  1. `task` 记录上带 `task:<id>` ref —— 一次拆好几条；
   *  2. `assign` 记录上的结构化 `assign` 字段 —— 按席位派单（fleet / orchestrator 走这条），
   *     它没有 task ref，条目按 `assign:<seatId>` 建。
   *
   * 还有第 3 种：子 Agent 自己开场写的那条 `claim`（refs 只有 `subagent:<id>`，不带任务）
   * —— 它不是声明，绝不能拿来当交付项，后面按「带不带 task ref」过滤。
   *
   * 以前只认第 1 种。于是派一个 Coder 出去干活后，右栏任务流永远「还没有派活」、
   * 拆解清单永远是空的 —— 左栏有人在跑、右栏说没人干活，两栏各说各话。
   */
  const declared = new Map<string, string>();
  for (const entry of input.board) {
    if (entry.seq <= batchStart) continue;
    if (entry.kind !== "task" && entry.kind !== "claim") continue;
    for (const ref of entry.refs ?? []) {
      if (ref.startsWith("task:") && !declared.has(ref.slice(5))) declared.set(ref.slice(5), entry.text);
    }
    /* 结构化派活：一条 assign = 一条交付项，id 用席位名，勾选即写 artifact。 */
    for (const row of entry.assign ?? []) {
      const id = "assign:" + row.seat.toLowerCase();
      if (!declared.has(id)) declared.set(id, row.task);
    }
  }
  const delivered = new Set<string>();
  for (const entry of input.board) {
    if (entry.kind !== "artifact") continue;
    for (const ref of entry.refs ?? []) {
      if (ref.startsWith("task:")) delivered.add(ref.slice(5));
    }
  }
  const tasks: CollabTask[] = [...declared].map(([id, label]) => ({
    id,
    label,
    done: delivered.has(id),
  }));

  const parentId = `session:${sessionId}`;
  /** 主 Agent 自己的工具与思考：与子 Agent 共用同一条流水与同一套派生规则。 */
  const parentCalls = input.parentActivity?.toolCalls ?? [];
  const parent: CollabAgent = {
    id: parentId,
    /** 席位名固定，不跟着会话走（见 lib/collab/seats.ts）。会话身份放 sessionLabel。 */
    name: "Director",
    sessionLabel: input.sessionTitle?.trim() || sessionId.slice(0, 8),
    seat: "parent",
    kind: "parent",
    parentId: null,
    depth: 0,
    /* blocked 优先：子 Agent 卡住时，主 Agent 也标阻塞（这也是 gate 的证据）。 */
    status:
      children.some((child) => child.status === "blocked")
        ? "blocked"
        : input.parentWorking === true || parentCalls.some((call) => call.status === "running")
          ? "working"
          : aggregateStatus(children),
    state: "active",
    task: "",
    startedAt: children.reduce((min, child) => Math.min(min, child.startedAt), Number.POSITIVE_INFINITY),
    endedAt: null,
    /* 主 Agent 的心跳取它自己最近一次工具/思考；一次都没动过就退回 startedAt（下面兜底）。 */
    lastActiveAt: lastActivityAt(
      children.reduce((min, child) => Math.min(min, child.startedAt), Number.POSITIVE_INFINITY),
      parentCalls,
      input.parentActivity?.thoughts ?? [],
    ),
    /*
     * 有子 Agent 时量的是"通过校验的比例"；没有子 Agent 时退回交付清单比例，
     * 否则一个人干完全程（就没派过活）的会话，Director 卡片的进度条永远停在 0。
     */
    progress: children.length === 0
      ? (tasks.length === 0 ? 0 : Math.round((tasks.filter((task) => task.done).length / tasks.length) * 100))
      : Math.round((children.filter((child) => child.state === "archived" && child.verified).length / children.length) * 100),
    turns: children.length,
    /* 父席位只由**有校验义务**的子 Agent 决定绿红：无义务的紫色不传染。 */
    verified:
      children.length > 0 &&
      children.every((child) => child.verified || child.verificationRequired !== true),
    ...(aggregateTone(children) ? { verificationTone: aggregateTone(children) } : {}),
    unverified: children.some((child) => child.unverified && child.verificationRequired === true),
    toolTotal: children.reduce((sum, child) => sum + child.toolTotal, 0) + parentCalls.length,
    toolDone:
      children.reduce((sum, child) => sum + child.toolDone, 0) +
      parentCalls.filter((call) => call.status !== "running").length,
    sessionId,
    avatar: avatarForId(parentId),
    children: children.map((child) => child.id),
  };
  if (!Number.isFinite(parent.startedAt)) parent.startedAt = 0;
  if (!Number.isFinite(parent.lastActiveAt)) parent.lastActiveAt = parent.startedAt;

  const agents = [parent, ...children, ...seats];
  const byId: Record<string, CollabAgent> = {};
  for (const agent of agents) byId[agent.id] = agent;

  const handoffs: CollabHandoff[] = children.map((child) => ({ from: parentId, to: child.id }));

  const stream: CollabStreamItem[] = [];
  // 派生记录：谁派的、什么时候派的，进流水而不是只躺在任务流里。
  for (const agent of children) {
    stream.push({
      id: `recruit:${agent.id}`,
      at: agent.startedAt,
      kind: "recruit",
      authorId: parentId,
      authorName: parent.name,
      role: "parent",
      text: agent.name,
      detail: agent.seat === "fleet" ? "fleet" : "sub",
      tone: agent.state === "active" ? "running" : "info",
    });
  }
  for (const entry of input.board) {
    /* 泳道切换不进流水：见 isLaneRef。 */
    if (isLaneRef(entry.refs)) continue;
    stream.push(boardItem(entry, parentId));
  }
  mergeReceipts(stream);
  /*
   * 同一个回答不许在流里出现两遍。
   *
   * 一轮说完，Host 先 message_end 留 settledText、再开下一轮工具：那几秒里「上一轮的终稿」
   * 与新一帧的「还在说」同时成立，两条都进流水 —— 人看到的是同一段话上面一条半截、
   * 下面一条完整，中间还夹着个光标（截图里 Director 那两块）。
   * 判据是正文互含：流式那段要么是终稿的前缀（还在写），要么终稿已经完整包含它；
   * 反过来也一样。只压「还在说」那一侧 —— 终稿是落定的真相，不能为了去重把它删掉。
   */
  /* 判断做成循环，跑在推送之后：流式那条要等这一帧 push 完才存在（原先插在
     mergeReceipts 后面，等于对着还没生成的条目做，一条都删不掉 —— 有测试才发现）。 */
  const settledText = new Map<string, { text: string; turn?: number }>();
  const settledAuthors = new Set<string>();
  for (const entry of input.board) if (entry.text.trim()) settledAuthors.add(entry.author.id);
  const stripTailNote = (text: string) => text.replace("（已截断）", "").trim();
  /**
   * 这条流式预览与某条终稿是同一段话吗。
   *
   * 两个判据，任一成立即可 —— 只看正文互含不够：Host 推的「还在说」是末尾一段
   * （streamingTextOf 从 1200 字处下刀、且从换行处切），终稿是 tailOf 的另一份切片，
   * 两边都缺开头，互含关系根本不成立。
   *   ① 文本身份相同：去掉「（已截断）」后逐字相等；
   *   ② 正文互含：前缀 / 包含关系（短回答，或一边比另一边短）。
   * 轮次只管「别把上一轮的终稿和新一轮的开头配成一对」，不参与身份判定。
   */
  const sameTalk = (item: CollabStreamItem, talk: { text: string; turn?: number }) => {
    const part = stripTailNote(item.text);
    const full = stripTailNote(talk.text);
    if (!part || !full) return false;
    if (part === full) return true;
    /* 短句不靠包含关系判：一句「好的」会出现在任何回答里，那是误杀。 */
    if (Math.min(part.length, full.length) < 24) return false;
    if (full.startsWith(part) || part.startsWith(full)) return true;
    /* 两边都被 HMAC… 不需要：都是「末尾一段」，所以比中段：较长者的尾部或头部
       包含较短者即算同一条。1200 字尾巴永远是终稿 4000 字尾巴的尾部子串。 */
    const [longer, shorter] = full.length >= part.length ? [full, part] : [part, full];
    return longer.includes(shorter);
  };
  /* 去重放在推送之后做（调用点在这段下面）：流式那条要等这一帧 push 完才存在。 */
  const dropStaleStream = () => {
    for (const item of stream) {
      /* ② 终稿本身：黑板里已有同一段话的正式记录 -> 终稿让位。保留 board 记录，它信息量更大。 */
      const isSettled = item.id.startsWith("settled:");
      if (!item.streaming && !isSettled) continue;
      const talk = settledText.get(item.authorId);
      const dupStream = item.streaming && talk && sameTalk(item, talk);
      const dupSettled = isSettled && stream.some((other) =>
        other !== item &&
        other.authorId === item.authorId &&
        other.kind === "board" &&
        !other.streaming &&
        !other.id.startsWith("settled:") &&
        sameTalk({ text: other.text } as CollabStreamItem, { text: item.text }),
      );
      if (dupStream || dupSettled) (item as { stale?: boolean }).stale = true;
    }
    for (let i = stream.length - 1; i >= 0; i -= 1) {
      if ((stream[i] as { stale?: boolean }).stale) stream.splice(i, 1);
    }
  };
  /* 主 Agent 的工具行与思考卡：没有这一段，右栏 Director 就没有「正在干什么」的证据。 */
  /* 进行中的正文：主 Agent 的末尾一段也进流水（左栏最后一条带光标）。 */
  if (input.parentActivity?.streaming) {
    stream.push({
      id: "stream:" + parentId,
      at: Math.max(parent.lastActiveAt, parent.startedAt),
      kind: "board",
      authorId: parent.id,
      authorName: parent.name,
      role: "parent",
      text: input.parentActivity.streaming,
      streaming: true,
      tone: "running",
    });
  }
  /* 气泡撤掉后接管的那一段（见 settledText 注释）。没有 streaming 标记：
     它不是"正在说"，文案与光标都不该按进行中画。 */
  if (input.parentActivity?.settledText) {
    const { text, at, turn } = input.parentActivity.settledText;
    stream.push({
      id: "settled:" + parent.id,
      at,
      kind: "board",
      boardKind: "answer",
      authorId: parent.id,
      authorName: parent.name,
      role: "parent",
      text,
      ...(typeof turn === "number" ? { turn } : {}),
      tone: "info",
    });
  }
  for (const thought of input.parentActivity?.thoughts ?? []) stream.push(thoughtItem(parent, thought));
  for (const call of parentCalls) stream.push(toolItem(parent, call));
  for (const agent of children) {
    const source = [...input.subagents, ...input.fleet].find((view) => view.id === agent.id);
    if (source?.streaming) {
      stream.push({
        id: "stream:" + agent.id,
        at: Math.max(agent.lastActiveAt, agent.startedAt),
        kind: "board",
        authorId: agent.id,
        authorName: agent.name,
        role: agent.seat === "fleet" ? "fleet" : "subagent",
        text: source.streaming,
        streaming: true,
        tone: "running",
      });
    }
    for (const thought of source?.thoughts ?? []) stream.push(thoughtItem(agent, thought));
    for (const call of source?.toolCalls ?? []) stream.push(toolItem(agent, call));
  }
  for (const item of stream) {
    if (item.id.startsWith("settled:")) settledText.set(item.authorId, { text: item.text, turn: item.turn });
  }
  stream.sort(BY_TIME);
  dropStaleStream();
  const limit = input.streamLimit ?? 240;
  /**
   * 截断只能切"过程"，不能切"结论"。
   *
   * 旧写法 `stream.slice(-limit)` 是纯按条数保留末尾：一轮跑完会长出几十条工具行与
   * 思考卡，条数一旦越过 limit，被切掉的恰好是最早那几条 —— 包括这条任务是怎么派出去的
   * （recruit 行）。
   * 表现为「明明已经跑完了，协作里却看不到那条消息」，而 Host 的数据是齐的。
   *
   * 现在：切掉的那一段里如果有派活/黑板记录，把它们钉在保留区最前面（最多 20 条），
   * 名额不够就再多挤掉一些过程行 —— 结论永远优先于过程。
   */
  const visible =
    stream.length <= limit
      ? stream
      : keepTail(stream, limit);

  const archived = children.filter((child) => child.state === "archived");
  /**
   * 在等人手的人不算「运行中」。
   *
   * 口径是刻意的：他确实还是 active（进程没退），但手上没在推进 —— 申请已经写到
   * 黑板上，等的是名额或人手。把它算进「运行中」会让 gate 的「没有运行中的 Agent」
   * 永远差一个数，同时板头「N 个在跑」也会把"在排队"说成"在干活"。
   */
  const awaitingChildren = new Set(openPeopleRequests(input.board ?? []).map((request) => request.authorId));
  const running = children.filter((child) => child.state === "active" && !awaitingChildren.has(child.id));
  /**
   * 进 gate 的「未通过校验」只算**真有校验义务却没通过**的：
   *
   * 1. turns=0 的空转终局没有可校验产出 —— 见下；
   * 2. 报告里压根没提测试/构建/类型检查的子 Agent 也算「无校验义务」。
   *
   * 第 2 条是这一版补的。Host 的判定只从报告文字里正则找 "tests passed / 0 errors"
   * 这类结果（agent-host/subagent-verification.ts），而中文总结、只读调查、纯样式
   * 改动一律不会写这些字面 —— 于是它们永远 verified:false，gate 就永久卡在
   * 「全部子 Agent 通过校验」，人看着红框却没有任何一步能做。
   *
   * 判据取 child.verificationRequired：由 Host 标出「报告或工具里确实出现过
   * 测试/校验动作」。有这个标记却没通过 = 真的测了并且失败，那才是阻塞证据；
   * 没有标记 = 本来就没有测试可跑，记作不阻塞（gate 那一行仍显示 通过数/总数）。
   */
  const unverified = children.filter(
    /* 只认 Host 显式标的「有校验义务」：缺省（旧记录）与 false 都不进 gate。 */
    (child) =>
      child.unverified &&
      child.turns > 0 &&
      (child.verificationTone === "failed" ||
        (child.verificationTone === "unproven" && child.verificationRequired === true)),
  );
  /**
   * 「黑板上有交付物」：artifact 记录 **或** 带了 commit/verify 证据的汇报。
   *
   * 只数 kind=artifact 是错的：面板的输入框里根本没有 artifact 这个类型按钮，
   * 而"做完一件事"的汇报天然带 commit:<sha> / verify:0:<cmd> 锚点（见 evidence.ts）。
   * 旧口径下这件事干得再实，deliver 也永远是 0 —— 人只能自己去点「放行」绕过它。
   */
  const artifacts = input.board.filter((entry) => entry.kind === "artifact" || isDelivery(entry)).length;
  /**
   * 已发出的指令条数：黑板上一行真派活都没有时，deliver 的红不是"缺交付"，是"还没开工"。
   *
   * 判据只认**能拉起人**的记录：claim（认领）、带 assign: 锚点的记录、@席位 点名的
   * 记录、task（人派的活）。note / question / answer 不算 —— 上一版对空板发的那句
   * 「gate 还阻塞在这些条件上」正是 note，它自己被算成指令就成了自指，催办后条件一条
   * 也没变绿。规则本体在 lib/collab/gate-fix.ts（recruit 分支）。
   */
  const dispatches = input.board.filter(
    (entry) =>
      entry.kind === "claim" ||
      entry.kind === "task" ||
      (entry.refs ?? []).some((ref) => /^assign:/i.test(ref.trim())) ||
      /^\s*@[a-z]/i.test(entry.text),
  ).length;
  /**
   * 空转：主 Agent 说「我马上去做」却一次工具都没调。判据见 lib/collab/stall.ts。
   *
   * 只报不卡（和 reviewed / audit 同一档）：这是启发式判断，误报时不该把整个
   * 准入检查变红。它红了以后，人点卡片上现有的「解除阻塞」就是一次催办，
   * 不为它单独加按钮。
   */
  const stall = detectStall({
    parentWorking: input.parentWorking === true || parentCalls.some((call) => call.status === "running"),
    openTasks: tasks.filter((task) => !task.done && !task.dropped).length,
    toolCalls: parentCalls,
    thoughts: input.parentActivity?.thoughts ?? [],
  });

  /**
   * 未决提问：按 seq 逐条算「哪一条还开着」，不再用净额。
   * 净额算不出是哪一条，也认不出「带 key 的提问已经被点名关掉」，
   * 于是面板会一直催一个早就答过的问题（判据在 lib/collab/decision-key.ts）。
   */
  const openQuestions = countOpenDecisions(input.board);

  /**
   * 空集不算阻塞：没有子 Agent 时「全部子 Agent 通过校验」是 vacuously true。
   * 之前的写法要求 children.length > 0，导致空板 + 刚打开面板时 gate 永远红着，
   * 让人误以为有东西卡住。真要卡，应该由 deliver / quiet 这些有实体的条件来卡。
   */
  /**
   * 只看「已归档但没通过校验」的子 Agent（unverified 已排除 cancelled / stopped，
   * 也只在 archived 时才计）。原先多了一个 `archived === children.length`：那要求
   * 每一个子 Agent 都进终态，只要有一个在跑 gate 就红 —— 可条件是「全部子 Agent
   * 通过校验」，在跑的那个既没通过也没失败，不该算阻塞证据。
   */
  const verifyPass = unverified.length === 0;
  /**
   * 复核：收口记录里有多少被**作者之外**的人看过。
   *
   * 没有收口记录时判 pass（空集不阻塞，与 verify 的 vacuously true 同一理由）：
   * 一条都没交付的时候说「没人复核」纯属噪声，真正该红的是 deliver。
   */
  const findings = reviewFindings(input.board);
  const reviewedCount = findings.filter((item) => item.reviewed).length;
  const reviewSummary = {
    pass: findings.length === 0 || reviewedCount === findings.length,
    value: reviewedCount + "/" + findings.length,
  };
  /**
   * solo 产物的复核覆盖率。
   *
   * 只报不卡（默认）：存量记录里几乎没有 solo: 锚点，一开就全场变红。真正逼人补审的
   * 是 Host 侧 —— finishSoloLane 对高危改动直接写一条 assign:qa，QA 复核完才有
   * review:<sha> 锚点。这条条件的作用是让人**看见**还有几条没被第二双眼睛看过。
   */
  const soloDeliveries = input.board.filter(
    (entry) => entry.kind === "artifact" && (entry.refs ?? []).some((ref) => ref.trim().startsWith("solo:")),
  );
  const soloAudited = soloDeliveries.filter((entry) => isReviewed(entry)).length;
  const auditSummary = {
    pass: soloDeliveries.length === 0 || soloAudited === soloDeliveries.length,
    value: soloAudited + "/" + soloDeliveries.length,
  };
  const conditions: CollabGateCondition[] = [
    {
      id: "verify",
      pass: verifyPass,
      value: `${children.filter((child) => child.verified).length}/${children.length}`,
    },
    /* 复核闸门默认**不阻塞**：存量记录里没人带 review: 锚点，一开就全场变红。
       PIFORGE_REVIEW_GATE=1 才把它算进 blockedBy —— 与 SEAT_AUTOROUTE 同一惯例。 */
    { id: "reviewed", pass: reviewSummary.pass, value: reviewSummary.value },
    { id: "deliver", pass: artifacts > 0, value: String(artifacts) },
    { id: "quiet", pass: openQuestions === 0, value: String(openQuestions) },
    { id: "idle", pass: running.length === 0, value: String(running.length) },
    { id: "audit", pass: auditSummary.pass, value: auditSummary.value },
    /* 值 = 卡在第几轮：0 表示没卡。 */
    { id: "stall", pass: !stall.stalled, value: stall.stalled ? String(stall.turn ?? 0) : "0" },
  ];
  /**
   * 复核只报不卡：条件仍然出现在列表里（面板能看见「3/5 有复核」），
   * 但默认不进 blockedBy。开关见 REVIEW_GATE_ENV 的注释。
   */
  const reviewGateOn = process.env.PIFORGE_REVIEW_GATE === "1" || process.env.PIFORGE_REVIEW_GATE === "true";
  const blockedBy = conditions
    .filter((condition) => !condition.pass)
    .filter((condition) => condition.id !== "reviewed" || reviewGateOn)
    /* audit 与 reviewed 同理：只报不卡，阻塞交给 Host 的补审流程。 */
    .filter((condition) => condition.id !== "audit")
    /* stall 同理：启发式，只报不卡。 */
    .filter((condition) => condition.id !== "stall")
    .map((condition) => condition.id);

  /* 授权面：`cap:<agent>:<skill|mcp>:<id>`，同 key 最后一条为准。 */
  const capByKey = new Map<string, CollabCap>();
  for (const entry of input.board) {
    if (entry.kind !== "grant") continue;
    const refs = entry.refs ?? [];
    const revoked = refs.includes("revoke");
    for (const ref of refs) {
      /* 从右往左切：agentId 自己带冒号（seat:coder / subagent:xxx）。
         老写法 parts[1] 会把 seat:coder 截成 "seat"，于是 UI 上"Coder 已授予"
         和宿主实际给出去的授权对不上 —— 界面上完全看不出来。 */
      if (!ref.startsWith("cap:")) continue;
      const rest = ref.slice(4);
      const lastColon = rest.lastIndexOf(":");
      if (lastColon < 0) continue;
      const id = rest.slice(lastColon + 1);
      const beforeId = rest.slice(0, lastColon);
      const kindColon = beforeId.lastIndexOf(":");
      if (kindColon < 0) continue;
      const kind = beforeId.slice(kindColon + 1);
      if (kind !== "skill" && kind !== "mcp") continue;
      const agentId = beforeId.slice(0, kindColon);
      if (!agentId || !id) continue;
      capByKey.set(`${agentId}|${kind}|${id}`, {
        agentId,
        kind,
        id,
        label: entry.text || id,
        granted: !revoked,
      });
    }
  }
  const caps: Record<string, CollabCap[]> = {};
  for (const cap of capByKey.values()) {
    (caps[cap.agentId] = caps[cap.agentId] ?? []).push(cap);
  }

  return {
    ...(input.pool ? { pool: input.pool } : {}),
    tasks,
    caps,
    agents,
    byId,
    stream: visible,
    groups: groupStream(visible),
    handoffs,
    gate: {
      state: blockedBy.length === 0 ? "open" : "blocked",
      conditions,
      blockedBy,
      dispatches,
      passed: conditions.filter((condition) => condition.pass).length,
    },
    triage: triageSignals(input.board, input.now),
    evidenceByTask: evidenceByTask(input.board),
    gateReleased: gateReleased(input.board),
    recalls: recallCounts(input.board),
    released: releasedAgents(input.board),
    stats: {
      /* 只数真文件，并把子 Agent 动过的文件算进来：派活之后板头数字必须跟着变。 */
      files: touchedFiles(input.board, [...input.subagents, ...input.fleet]).length,
      openQuestions,
      failedTools: stream.filter((item) => item.kind === "tool" && item.tone === "fail").length,
    },
    counts: {
      total: children.length,
      active: running.length,
      archived: archived.length,
      working: children.filter((child) => child.status === "working").length,
      blocked: children.filter((child) => child.status === "blocked").length,
      unverified: unverified.length,
    },
  };
}

/** 一次「信息过线」的判定窗口：这段时间内发生的入场/收工才播一次传送点。 */
export const FLOW_WINDOW_MS = 1_500;

/**
 * 「刚动过」的窗口：动效只在这个窗口里播，过期自动降级为静态。
 *
 * 为什么不给每个节点各开一个定时器：满屏循环动画等于没有重点，人第一眼会
 * 放弃读这块板。热态由数据本身（lastActiveAt）判定，视图重算就能得出。
 */
export const HOT_WINDOW_MS = 3_000;

/**
 * 这一帧该有动效的节点：最近 3 秒内动过，按新到旧取前 limit 个。
 *
 * limit 是「动效预算」：同时只允许这么多个在循环，其余一律静态 ——
 * 但状态本身（琥珀点、等人手角标、工具芯片）不受影响，关掉动画仍然可读。
 */
export function animatedAgentIds(
  agents: readonly CollabAgent[],
  now: number,
  limit = 2,
): string[] {
  return agents
    .filter((agent) => agent.state === "active" && agent.lastActiveAt > 0 && now - agent.lastActiveAt <= HOT_WINDOW_MS)
    .sort((left, right) => right.lastActiveAt - left.lastActiveAt)
    .slice(0, limit)
    .map((agent) => agent.id);
}

/**
 * 这条线上该不该跑一颗传送点，以及往哪个方向跑。
 *
 * 派活 = 主 Agent 往下发（绿），收工 = 子 Agent 往回交（蓝）。判据只用视图里
 * 已有的时间戳，不引入第二个开关（多一个开关就多一处会和真相打架的地方）：
 *   - down：刚入场或刚开始动（startedAt / lastActiveAt 落在窗口内）且还没进终态；
 *   - up：刚进终态（endedAt 落在窗口内）—— 收工返还信息。
 * 占位席位既没入场也没收工，永远不播：那是空位，不是 Agent。
 *
 * 放在模型层而不是组件里：这条判定的两种错法都很糟（常亮 = 整块板子永远在闪，
 * 永不触发 = 看不出派的活有没有人接），必须能被 node:test 直接钉住。
 */
export function flowOf(
  agent: {
    placeholder?: boolean;
    state: "active" | "archived";
    startedAt: number;
    endedAt: number | null;
    lastActiveAt: number;
  },
  now: number,
): "down" | "up" | null {
  if (agent.placeholder) return null;
  if (agent.endedAt !== null && agent.endedAt > 0 && now - agent.endedAt <= FLOW_WINDOW_MS) return "up";
  if (agent.state !== "active") return null;
  const born = agent.startedAt > 0 && now - agent.startedAt <= FLOW_WINDOW_MS;
  const kicked = agent.lastActiveAt > 0 && now - agent.lastActiveAt <= FLOW_WINDOW_MS;
  return born || kicked ? "down" : null;
}
