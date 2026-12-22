/**
 * Sub-agents (v0.5.0 stage 7).
 *
 * A sub-agent is a fully isolated AgentSession owned by the Agent Host: its
 * own in-memory SessionManager, its own context, read-only tools, and no access
 * to the parent's JSONL. The parent gets the final answer as a tool result.
 */

export type SubagentStatus = "running" | "completed" | "failed" | "cancelled";

export interface SubagentToolCallView {
  id: string;
  name: string;
  status: "running" | "ok" | "error";
  startedAt: number;
  endedAt: number | null;
  /** Truncated command/path/pattern, used for verification evidence. */
  detail?: string;
  /**
   * 这次调用碰过的文件路径（edit/write 的目标、bash 里能认出来的路径、交付文件）。
   *
   * 缺省 = Host 没采到，不是「没碰文件」。协作面板板头那格「N files」只认它和
   * 黑板的路径锚点 —— 以前数的是 refs 总条数，派几个人就凭空多几个文件，
   * 而子 Agent 真正改过的文件永远是 0。
   */
  refs?: string[];
  /**
   * 计划调用（`plan`）的原始参数。
   *
   * 只有 plan 会带：面板要把「第几步 / 共几步 / 当前步标题」折叠出来，而这些全在参数里
   * —— 一句 detail 摘要装不下。缺省 = 不是 plan 调用，或参数过大被丢掉。
   */
  args?: unknown;
  /** 结果摘录（有界）：面板把它画成终端块，不是完整日志。 */
  result?: string;
}
/**
 * 一轮助手消息的思考与花费。协作流水要画「思考过程 · N 段 · tokens · 费用」那张卡，
 * 而 SubagentView 原先只留最终文本与工具调用 —— 推理正文被丢在 Host 里，面板无从渲染。
 *
 * thinking 是已落定的思考正文（有界）；usage 是该轮用量。两者都可缺，
 * 缺了渲染层就不画，不要用 0 假装「这轮没花 token」。
 */
export interface SubagentThoughtView {
  at: number;
  /** 第几轮助手消息（1 起）。 */
  turn: number;
  thinking: string;
  /**
   * 这段思考的耗时（毫秒）。
   *
   * 面板的流水是一列"谁 · 在做什么 · 多久"：工具行都带时长，思考行原先只有
   * tokens 与费用，同一列里时间到它就断一次，看起来像"时间不连续"。
   * 可选：拿不到起点就不写，不用 0 充数。
   */
  ms?: number;
  usage?: SubagentUsageView;
}

export interface SubagentUsageView {
  input: number;
  cacheRead: number;
  output: number;
  /** 按 costCurrency 计价的成本合计；没定价时可缺。缺省视为 USD。 */
  cost?: number;
  /** 计价币种：由 usage 声明 / 模型目录 / provider 默认推导。 */
  costCurrency?: "USD" | "CNY";
}

/** Host-side check of the child's final report for test/build evidence. */
export interface SubagentVerification {
  verified: boolean;
  checkedAt: number;
  /** Human-readable explanation shown in the UI badge tooltip. */
  reason: string;
  /** Bounded excerpts that justified the decision. */
  evidence: string[];
  /**
   * 这一位**本来就有校验义务**吗 —— 报告或工具调用里出现过测试/构建/类型检查
   * 才算。false 表示「没东西可测」（纯样式、只读调查、中文总结没写测试结果）。
   *
   * 为什么单开一个字段而不是靠 reason 文字猜：gate 要按它决定「未通过校验」
   * 该不该算阻塞。没有校验义务的 verified:false 不是失败证据，把它算进阻塞
   * 会让 gate 永久红着，人看着红框却没有任何一步能做。
   */
  required?: boolean;
  /**
   * 三态结论：把「没验过」和「验了没过」分开。
   *
   * 一个布尔压不住两件事 —— 消费端各自用 required 再推一次，推岔了就会出现
   * 「准入检查说通过、席位抽屉说未通过」的自相矛盾，而且那个红色没有任何人能清掉。
   */
  tone?: VerificationTone;
}

/**
 * 校验结论三态。
 *
 * - `passed`   有证据且通过（含「只读核对」：确实读过文件并指到了具体行）
 * - `failed`   有证据且失败（报告或工具里出现过失败结论）
 * - `unproven` 没有可判定的证据（无校验义务、只引用了测试文件、纯只读产出）
 */
export type VerificationTone = "passed" | "failed" | "unproven";

/**
 * 读三态：老记录没有 `tone` 字段，按 `verified` + `required` 反推。
 *
 * 缺省的 required 一律当「无义务」：历史数据里缺这个字段，说明当时没有阻塞任何
 * 东西，把它当阻塞会让旧会话一打开就全红。
 */
export function verificationTone(
  verification?: { verified?: boolean; required?: boolean; tone?: VerificationTone } | null,
): VerificationTone | undefined {
  if (!verification) return undefined;
  const tone = verification.tone;
  if (tone === "passed" || tone === "failed" || tone === "unproven") return tone;
  if (verification.verified === true) return "passed";
  return verification.required === true ? "failed" : "unproven";
}

/**
 * 派给一个子 Agent 的预算（Host 算出来的档位，或派活方的显式值）。
 *
 * 为什么进契约：面板要画「已用/额度」，主 Agent 要判断「还值不值得等」，两边
 * 得看同一份数字。这些数以前只活在 Host 的 record 里，界面只能显示「12 秒 ·
 * Working」—— 看起来像在干活，其实预算早就见底了。
 */
export interface SubagentBudget {
  /** 上下文预算（token）：显式值 / 环境变量 / 按计划估档，见 agent-host/subagent-budget.ts。 */
  contextTokens: number;
  /** 轮数预算；null = 无硬上限（常驻舰队）。 */
  maxTurns: number | null;
  /** 档位（probe / normal / heavy / sweep）；缺 = 没走档位（常驻舰队）。 */
  tier?: string;
  /** 最近一次观测到的上下文用量（token）；还没有用量时缺省。 */
  usedTokens?: number;
  /** 已用轮数。 */
  turns?: number;
}

export interface SubagentView {
  id: string;
  /** User-facing name chosen by the parent agent. */
  name: string;
  task: string;
  /** Parent agent session that spawned it. */
  parentSessionId: string;
  /** Working directory of the parent session (project attribution in the rail). */
  cwd?: string;
  status: SubagentStatus;
  startedAt: number;
  endedAt: number | null;
  /** Wall-clock elapsed; keeps growing while running. */
  durationMs: number;
  /** Incremental assistant text (tail-capped). */
  output: string;
  toolCalls: SubagentToolCallView[];
  /** 每轮已落定的思考正文 + 用量（有界）；缺 = 这个 Agent 从没回传过。 */
  thoughts?: SubagentThoughtView[];
  /** 派活时划给它的预算 + 已用量：面板据此画「已用/额度」。 */
  budget?: SubagentBudget;
  /**
   * 本轮正在输出的末尾一段（有界）。
   *
   * 只给「进行中气泡」用：正式正文在 message_end 后由黑板回帖落定。
   * 缺省 = 这一轮没在输出。
   */
  streaming?: string;
  error?: string;
  /** Present after the child finishes; absent while running. */
  verification?: SubagentVerification;
  /**
   * 驻留观察：父 Agent 明确要求保留这一位（例如还要追问、或人在面板上钉住）。
   * 只有它为 true 的记录才不受 MAX_FINISHED 淘汰；其余收尾后一律可以回收。
   */
  resident?: boolean;
  /** 收尾后记录已被回收：只剩这一条摘要，明细（输出/工具/思考）已经放掉。 */
  reclaimed?: boolean;
}

/** Lifecycle frames carried on the `subagents` topic (alongside the snapshot). */
export type SubagentLifecycleEvent =
  | { type: "subagent_started"; agent: SubagentView; timestamp: number }
  | {
      type: "subagent_output";
      id: string;
      name: string;
      text: string;
      toolCall?: SubagentToolCallView;
      /** 一轮收尾时带回的思考 + 用量：流水用它画思考卡，不必等 finished。 */
      thought?: SubagentThoughtView;
      timestamp: number;
    }
  | { type: "subagent_finished"; agent: SubagentView; timestamp: number };

/** 协作场（一个父会话 + 它派出的所有席位）的 token 账本快照：面板画「已用/上限」。 */
export interface SubagentPoolBudget {
  cap: number;
  spent: number;
  reserved: number;
  remaining: number;
}

export interface SubagentSnapshot {
  agents: SubagentView[];
  /** 按 parentSessionId 分场的账本快照；没有账本的会话缺省。 */
  pools?: Record<string, SubagentPoolBudget>;
  /** Most recent lifecycle event; absent on the initial snapshot. */
  event?: SubagentLifecycleEvent;
  /** Coalesced lifecycle delta since the previous broadcast (ordered). */
  events?: SubagentLifecycleEvent[];
}
