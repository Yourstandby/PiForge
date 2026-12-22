/**
 * 多 Agent 的「省钱阀门」（任务三）。
 *
 * 子 Agent / 舰队 Agent 的成本不是"一次调用"，而是**主 Agent ↔ 子 Agent 之间反复
 * 来回**：每追一问，子 Agent 都要把整段上下文重新送一遍，主 Agent 又要把回包再送一遍。
 * 所以这里设三道闸：
 *
 * 子 Agent / 舰队 Agent 的成本不是"一次调用"，而是**主 Agent ↔ 子 Agent 之间反复
 * 来回**：每追一问，子 Agent 都要把整段上下文重新送一遍，主 Agent 又要把回包再送一遍。
 * 所以这里设三道闸：
 *
 *   1. 轮数上限：**可配置**（默认 12 轮，`PIFORGE_SUBAGENT_MAX_TURNS` 覆盖）；
 *      触达后不静默 abort，而是回一份 `need_help` 报告（含已用轮数 / 最后一次有效动作）；
 *   2. 强制摘要：回给主 Agent 的永远是一段极简摘要，原始长日志只留在面板里；
 *   3. 上下文熔断：单个 Agent 单轮上下文超过 24k tokens 立刻中断并标错
 *      （`PIFORGE_SUBAGENT_CONTEXT_TOKENS` 覆盖）。
 *
 * 为什么上限从 3 提到 6：实测（docs/optimizations/subagent-runtime-audit.md）
 * 内聚模块任务需要 4–5 次工具调用，3 轮硬阀先于"连续 5 轮无进展"的 progress-guard
 * 触发，导致后者永远不生效、任务全部静默取消。上限必须**高于**空转阈值（5），
 * 空转阀才轮得到生效。
 */

/**
 * 一次性子 Agent 的默认轮数上限（含第 1 轮）。
 *
 * 6 → 12：6 轮只够"读两个文件 + 跑一次测试 + 报告"，做一件事就没了；而子 Agent
 * 现在默认继承 bash/write/edit，干的是真活，轮数比空转阀（5 轮无进展）低反而更浪费。
 */
export const DEFAULT_SUBAGENT_MAX_TURNS = 12;
/** 覆盖一次性子 Agent 轮数上限的环境变量。 */
export const SUBAGENT_MAX_TURNS_ENV = "PIFORGE_SUBAGENT_MAX_TURNS";
/** 兼容旧名：默认上限（不是硬编码常量，因为可被环境变量覆盖）。 */
export const MAX_DISCUSSION_TURNS = DEFAULT_SUBAGENT_MAX_TURNS;
/**
 * 单个 Agent 单轮上下文上限（token）。超过就熔断。
 *
 * 10k → 24k → 64k：一个 600 行的 TS 文件约 8k tokens，10k 意味着「读一个文件就没」，
 * 实测派活时子 Agent 常常在读第二个文件时整轮报废 —— 那是把推理质量按件贱卖。
 * 64k 约等于 8 个中等文件 + 一次测试输出，仍能挡住跑飞的那种。
 */
export const CONTEXT_BREAKER_TOKENS = 64_000;

/**
 * 熔断端口径：**只算本轮新进上下文的 token**（input + output），不算 cacheRead。
 *
 * 这一行以前是 `input + cacheRead + output`，后果是把「缓存复用」当成「新增负担」：
 * 一个已经聊到 200k、其中 190k 命中缓存的 Agent，每次请求都会被算成 200k ——
 * 于是它越接近能干活的深度，越先被自己杀掉。实测里 6 个 UI 席位开局读一个 CSS
 * 就全灭，正是这个口径造成的。
 *
 * cacheRead 的单价约为 input 的 1/10，它既不是新信息、也不是本轮的花费主项；
 * 面板上仍然单独展示（SubagentBudget.cacheReadTokens），只是不参与熔断判定。
 */
export function billedContextTokens(usage: {
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
} | null | undefined): number | null {
  if (!usage) return null;
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const total = input + output;
  return Number.isFinite(total) ? total : null;
}
/** 覆盖上下文熔断阈值的环境变量。 */
export const SUBAGENT_CONTEXT_TOKENS_ENV = "PIFORGE_SUBAGENT_CONTEXT_TOKENS";

/** 解析上下文熔断阈值：非法值回落默认并写明原因（不静默）。 */
export function resolveSubagentContextBudget(
  env: Record<string, string | undefined> = process.env,
): { tokens: number; source: "default" | "env" | "env_invalid"; reason: string } {
  const raw = env[SUBAGENT_CONTEXT_TOKENS_ENV]?.trim();
  if (!raw) {
    return { tokens: CONTEXT_BREAKER_TOKENS, source: "default", reason: "未设置，用默认 " + CONTEXT_BREAKER_TOKENS };
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 4_000) {
    return {
      tokens: CONTEXT_BREAKER_TOKENS,
      source: "env_invalid",
      reason: `${SUBAGENT_CONTEXT_TOKENS_ENV}="${raw}" 非法（需 ≥4000 的整数），回落 ${CONTEXT_BREAKER_TOKENS}`,
    };
  }
  return { tokens: parsed, source: "env", reason: `${SUBAGENT_CONTEXT_TOKENS_ENV}=${parsed}` };
}
/** 回给主 Agent 的摘要上限（字符）≈ 300 tokens。 */
export const MAX_PARENT_REPORT_CHARS = 1_200;
/** 摘要在面板里指向原始输出的提示。 */
export const REPORT_TRUNCATED_NOTICE = "（完整输出留在右侧 Agents 面板，这里只给摘要）";

export interface TurnLimitDecision {
  maxTurns: number;
  source: "default" | "env" | "env_invalid";
  reason: string;
}

/**
 * 解析轮数上限：`PIFORGE_SUBAGENT_MAX_TURNS` > 默认 6。
 * 非法值（非整数 / <1 / NaN）回落默认并写明原因 —— 宁可多给一轮，
 * 也不要因为一个手滑的环境变量把子 Agent 全部封死。
 */
export function resolveSubagentMaxTurns(
  env: Record<string, string | undefined> = process.env,
): TurnLimitDecision {
  const raw = env[SUBAGENT_MAX_TURNS_ENV]?.trim();
  if (!raw) {
    return {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      source: "default",
      reason: `未设置 ${SUBAGENT_MAX_TURNS_ENV}：默认 ${DEFAULT_SUBAGENT_MAX_TURNS} 轮`,
    };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      source: "env_invalid",
      reason: `${SUBAGENT_MAX_TURNS_ENV}="${raw}" 非法（需 ≥1 的整数），回落默认 ${DEFAULT_SUBAGENT_MAX_TURNS} 轮`,
    };
  }
  return { maxTurns: parsed, source: "env", reason: `${SUBAGENT_MAX_TURNS_ENV}=${parsed}` };
}

/** 轮数闸门的三种状态：预算内 / 缓冲轮 / 已用满。 */
export type TurnGate = "open" | "grace" | "hard";

export interface TurnBudget {
  allowed: boolean;
  /** 即将使用的那一轮的序号（1 起）。 */
  turns: number;
  /** `null` = 无硬上限（常驻舰队 Agent）。 */
  maxTurns: number | null;
  state: TurnGate;
  /** 缓冲轮额度（本次判定的 grace 有多大）。 */
  graceTurns?: number;
  reason?: string;
}

/**
 * 缓冲轮额度：预算用满后还允许几轮收口。
 *
 * 轮数不是成本代理（读一行和读十个文件都算一轮），所以到点直接掐是拿能力换假设的
 * 省钱。给一小段缓冲，让它在倒数轮里把结论/交接写出来，成本只有几轮，
 * 省掉的却是一次「重新派活 + 重新寻路」。上限 6 轮，防止缓冲变成第二个硬上限。
 */
export function turnGraceOf(maxTurns: number): number {
  if (!Number.isFinite(maxTurns) || maxTurns <= 0) return 0;
  return Math.min(6, Math.max(2, Math.ceil(maxTurns / 2)));
}

/**
 * 还能不能再开一轮？
 *
 * `turns` 是**即将使用的那一轮的序号**（1 起）—— 第 `maxTurns` 轮必须放行，
 * 第 `maxTurns + 1` 轮才拦。所以判据是 `used <= maxTurns`：
 * 早期用 `used < maxTurns` 等于少给一轮（off-by-one，实测把 2 轮以上的任务
 * 全部误杀成 cancelled）。
 *
 * `maxTurns = null` → 无硬上限（常驻舰队）：只受 progress-guard 约束。
 */
export function checkTurnBudget(
  turns: number,
  maxTurns: number | null = DEFAULT_SUBAGENT_MAX_TURNS,
  options: { grace?: number } = {},
): TurnBudget {
  const used = Math.max(0, Math.floor(turns));
  if (maxTurns === null) {
    return { allowed: true, turns: used, maxTurns: null, state: "open" };
  }
  if (used <= maxTurns) {
    return { allowed: true, turns: used, maxTurns, state: "open" };
  }
  const grace = options.grace ?? turnGraceOf(maxTurns);
  if (used <= maxTurns + grace) {
    return {
      allowed: true,
      turns: used,
      maxTurns,
      state: "grace",
      graceTurns: grace,
      reason:
        `${maxTurns} 轮预算已用满，进入缓冲（还剩 ${maxTurns + grace - used} 轮）：` +
        "停开新工作，把已做什么（file:line）/ 还差什么 / 下一步写清楚。",
    };
  }
  return {
    allowed: false,
    turns: used,
    maxTurns,
    state: "hard",
    graceTurns: grace,
    reason:
      `已用满 ${maxTurns} 轮预算 + ${grace} 轮缓冲（单次请求-响应制）。` +
      "需要更多轮时，请让主 Agent 在派活时显式给 maxTurns（或换常驻舰队 Agent），不要原样重试。",
  };
}

/** 上下文超预算时该做什么：压缩后继续 / 直接停。 */
export type ContextAction = "ok" | "compact" | "stop";

export interface ContextBreach {
  /** 超过阈值（= state 不是 ok）。保留旧字段，调用方改判 state。 */
  breached: boolean;
  tokens: number;
  limit: number;
  state: ContextAction;
  reason?: string;
}

/**
 * 熔断判定：**先压缩，压不动才停**。
 *
 * 旧版一旦超限就 abort。那是把终止点选在了最贵的时刻 —— 前面的上下文已经付过钱，
 * 直接丢弃等于全损。现在分三态：
 *   - `ok`：没超；
 *   - `compact`：超了但还没压缩过 → 调用方把大工具输出外置到磁盘后继续；
 *   - `stop`：压缩过仍超（或压根没有可外置的东西）→ 才是真熔断。
 *
 * `tokens` 取不到（null / NaN / 负数）时不熔断 ——
 * 宁可少拦一次，也不要因为拿不到用量就把正常任务打断。
 */
export function checkContextBreaker(
  tokens: number | null | undefined,
  limit = CONTEXT_BREAKER_TOKENS,
  options: { compacted?: boolean } = {},
): ContextBreach {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
    return { breached: false, tokens: 0, limit, state: "ok" };
  }
  const used = Math.round(tokens);
  if (used <= limit) return { breached: false, tokens: used, limit, state: "ok" };
  if (!options.compacted) {
    return {
      breached: true,
      tokens: used,
      limit,
      state: "compact",
      reason:
        `上下文已达 ${used.toLocaleString()} tokens，超过单 Agent ${limit.toLocaleString()} tokens 熔断阈值：` +
        "先把大工具输出外置到磁盘、压缩后再继续（不中断本轮）。",
    };
  }
  return {
    breached: true,
    tokens: used,
    limit,
    state: "stop",
    reason:
      `上下文已达 ${used.toLocaleString()} tokens，超过单 Agent ${limit.toLocaleString()} tokens 熔断阈值，` +
      "且压缩后仍在预算之外。已中断本轮：请缩小题问范围，或把任务拆成几个短任务重新派发。",
  };
}

/**
 * 把子 Agent 的最终输出压成「一句话/极简摘要」再回给主 Agent。
 *
 * 只做确定性压缩（不额外调模型，避免为了省钱再花一次钱）：
 *   - 去掉重复空行、行尾空白；
 *   - 保留开头的结论段 + 最多 6 条要点行（`-` / `*` / `1.` / 路径:行号）；
 *   - 超出预算就在句末截断并标注。
 */
export function condenseReport(
  raw: string,
  budget: number = MAX_PARENT_REPORT_CHARS,
): { text: string; condensed: boolean } {
  const source = (raw ?? "").replace(/\r/g, "").replace(/[ \t]+$/gm, "");
  const lines = source
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line, index, all) => !(line === "" && index > 0 && all[index - 1] === ""));
  const cleaned = lines.join("\n").trim();
  if (!cleaned) return { text: "(子 Agent 没有产出文本)", condensed: false };
  if (cleaned.length <= budget) return { text: cleaned, condensed: false };

  const bullet = /^\s*(?:[-*•]|\d+[.)])\s+/;
  const kept: string[] = [];
  let used = 0;
  for (const line of cleaned.split("\n")) {
    const isBullet = bullet.test(line);
    // 只留结论行与要点行，正文段落超过 3 行就不再累计。
    if (!isBullet && kept.filter((item) => !bullet.test(item)).length >= 3) continue;
    if (used + line.length + 1 > budget - REPORT_TRUNCATED_NOTICE.length - 8) break;
    kept.push(line);
    used += line.length + 1;
  }
  const body = kept.join("\n").trim() || cleaned.slice(0, Math.max(0, budget - 80)).trim();
  return {
    text: `${body}\n\n${REPORT_TRUNCATED_NOTICE}`,
    condensed: true,
  };
}

/** 熔断/超限时回给主 Agent 的统一文案（tool result 里直接给模型看）。 */
export function guardFailureText(kind: GuardTrip, detail: string): string {
  const label = kind === "turns" ? "轮数上限" : kind === "context" ? "上下文熔断" : "空转中断";
  return `【${label}】${detail}\n（这是省钱阀门主动中断，不是工具报错；请调整策略后继续。）`;
}

/** 阀门类型：轮数 / 空转 / 上下文。 */
export type GuardTrip = "turns" | "progress" | "context";

export interface SubagentFailureInput {
  id: string;
  name: string;
  /** 控件里的状态（cancelled / failed / timed out…）。 */
  status: string;
  /** 命中的阀门；null = 没命中阀门（超时 / 父 Agent 取消 / 真实报错）。 */
  trip: GuardTrip | null;
  /** 已用轮数。 */
  turns: number;
  /** 轮数上限；null = 无硬上限（常驻舰队）。 */
  maxTurns: number | null;
  /** 最后一次有效动作（如 `read agent-host/subagents.ts（ok）`）；null = 从没调用过工具。 */
  lastAction: string | null;
  /** 原始原因（guard 原文 / 异常文本）。 */
  reason?: string | null;
  /** 已落定的改动文件（去重、有界）：轮数触顶时主 Agent 靠它判断「干了多少、要不要续派」。 */
  changedFiles?: string[];
  /**
   * 子 Agent 最后一轮的结论原文（bounded）。
   *
   * 撞线时最容易浪费的就是这段：它可能已经把「根因 + 建议」写完了，只差一轮没说完，
   * 而回包如果只给 diff，主 Agent 得自己重新读一遍代码才能得出同样的结论。
   */
  conclusion?: string | null;
  timedOut?: boolean;
}

/**
 * ok:false 的回包文案 —— 一次性子 Agent 与常驻舰队共用。
 *
 * 为什么不用一句 `Sub-agent "x" was cancelled.`：那句话把“轮数用完 / 空转 / 上下文熔断 /
 * 真报错”压成同一个字符串，主 Agent 无法区分“缺上下文”和“死循环”，只能原样重试（烧钱）。
 * 这里把 id / 已用轮数 / 最后一次有效动作 / 下一步建议全部拼上。
 */
export function buildSubagentFailureReport(input: SubagentFailureInput): string {
  const limit = input.maxTurns === null ? "无硬上限" : String(input.maxTurns);
  const lastAction = input.lastAction ?? "无（从未调用过任何工具）";
  const status = input.trip === "turns" || input.trip === "progress" ? "need_help" : "failed";
  const headline = (() => {
    if (input.timedOut) return "超时被中断";
    if (input.trip === "turns") return "轮数上限已用满，需要主 Agent 接手";
    if (input.trip === "progress") return "连续多轮无进展，已按空转中断";
    if (input.trip === "context") return "单轮上下文超限（超过本档上下文预算）";
    if (input.status === "cancelled") return "被主 Agent 取消";
    return "执行失败";
  })();
  const nextSteps = (() => {
    if (input.trip === "turns") {
      /**
       * 交接单：轮数触顶时 finally 仍会收工作树 diff，所以「干到哪」是可观测的。
       * 有改动 → 让主 Agent 先 apply 再续派；零改动 → 那是寻路失败，加轮数没用。
       */
      const files = input.changedFiles ?? [];
      const head =
        files.length > 0
          ? `已改 ${files.length} 个文件（${files.slice(0, 5).join(" / ")}${files.length > 5 ? " 等" : ""}），补丁见回包 workspace 段：先 apply，再只续派剩下的部分。`
          : "全程没有任何文件改动 —— 这一半路是在寻路而不是在干活，加轮数不解决问题。";
      return (
        head +
        "续派时把 maxTurns / token 预算显式给足，并在 taskPrompt 里直接给 file:line 锚点省掉寻路轮数；" +
        "需要反复试错的长活改用 herdr_spawn 常驻舰队 Agent（无硬轮数上限）。"
      );
    }
    if (input.trip === "progress") {
      return (
        "不要原样重试。补上入口文件路径 / 函数名后拆小任务重派；" +
        "若任务本身需要长时间探索，改用 herdr_spawn 常驻舰队 Agent。"
      );
    }
    if (input.trip === "context") {
      return (
        "缩小范围（只给一个文件或一段函数）后重派，避免把大输出读进子 Agent 上下文；" +
        "需要持续跟进则改用 herdr_spawn 常驻舰队 Agent 分步做。"
      );
    }
    if (input.timedOut) {
      return "任务过大：拆成几个短任务重派（或换常驻舰队 Agent），不要原样重试。";
    }
    return "先看 reason：缺文件/缺权限就补上再重派，同一输入不要原样重试。";
  })();

  const conclusion = (input.conclusion ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  const lines = [
    `Sub-agent "${input.name}" (${input.id}) 未交付：${headline}`,
    `status: ${status}`,
    `turns: ${input.turns}/${limit}`,
    `last_action: ${lastAction}`,
    ...(conclusion ? [`conclusion: ${conclusion}`] : []),
    `reason: ${(input.reason ?? "unknown error").replace(/\s+/g, " ").trim()}`,
    `next_steps: ${nextSteps}`,
  ];
  return lines.join("\n");
}
