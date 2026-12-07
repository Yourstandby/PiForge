/**
 * 工具输出预算（第二维度：输出瘦身）。
 *
 * 上下文被撑爆几乎从来不是"模型话太多"，而是某次 `bash` / `read` 把几千行
 * 日志原封不动塞进了历史 —— 之后每轮请求都要为这段死文本付钱。
 * 这里定义一份**可测的硬上限**：超过就把中间替换成一句明确的截断说明，
 * 并告诉模型怎么继续读（grep / sed / offset / tool_history_get）。
 *
 * 两种策略：
 *   - head-tail（日志、命令输出）：头尾都留，中间省略 —— 报错常在尾部；
 *   - head-only（文件内容）：只留头部，尾部靠 offset 续读，且**保留 pi 自己的
 *     `[Use offset=... to continue.]` 分页提示**，否则模型不知道还能往后读。
 */

export interface ToolOutputBudget {
  /** 硬上限：行数（防止成千上万行短日志）。 */
  maxLines: number;
  /** 硬上限：字符数（**主预算**；默认档 24000 字符 ≈ 6000 tokens，见 DEFAULT_MAX_CHARS）。 */
  maxChars: number;
  /** 保留头部字符数。 */
  headChars: number;
  /** 保留尾部字符数（head-only 策略为 0）。 */
  tailChars: number;
  /** 兼容旧调用：按字节判定的上限，保留字段不再作为主阈值。 */
  maxBytes: number;
  /** 保留头部行数（仅用于提示文案）。 */
  headLines: number;
  /** 保留尾部行数（仅用于提示文案）。 */
  tailLines: number;
  strategy: "head-tail" | "head-only";
}

/**
 * 默认预算：24000 字符（≈6000 tokens）+ 400 行兜底。
 * 目标是把常见的大输出一次取完，减少「截断 → 续读」的往返；超出后只留**前 9000 + 后 9000 字符**，
 * 中间用明确的截断说明代替。env `PIFORGE_TOOL_OUTPUT_CHARS` 的 500–200000 范围不变。
 */
export const DEFAULT_MAX_CHARS = 24_000;

export const DEFAULT_TOOL_OUTPUT_BUDGET: ToolOutputBudget = {
  maxLines: 400,
  maxChars: DEFAULT_MAX_CHARS,
  headChars: 9_000,
  tailChars: 9_000,
  maxBytes: 24_000,
  headLines: 40,
  tailLines: 40,
  strategy: "head-tail",
};

/**
 * `read` 是文件内容，需要**连续性**（模型会照着改代码），所以留头大尾小；
 * 超出部分用 `offset` / `grep` 续读。
 *
 * 为什么是 7 600 而不是默认的 24 000：`read` 的输出要能被模型**照着改代码**，
 * 截断一次就多一轮往返（实测真实文件按 4 000 字符切，读一个 300 行的模块要 3–5 轮）。
 * 又不能超过 `context-externalize` 的 8 000 字符阈值 —— 一过阈值，模型刚读完的结果
 * 就被换成占位符，改代码时又得读回来，等于凭空多一轮。两条约束把上限夹在 7 600，
 * `tool-output-budget.test.ts` 里有断言钉住这个关系。
 */
export const READ_TOOL_OUTPUT_BUDGET: ToolOutputBudget = {
  maxLines: 240,
  maxChars: 7_600,
  headChars: 6_000,
  tailChars: 1_600,
  maxBytes: 7_600,
  headLines: 200,
  tailLines: 40,
  strategy: "head-tail",
};

/** 文件内容型工具：按 `read` 的预算裁剪。 */
const FILE_CONTENT_TOOLS = new Set(["read"]);

/**
 * A/B 实验开关：`PIFORGE_TOOL_OUTPUT_CHARS`（L-D 的独立臂）。
 *
 *   - 不设        → 4 000（**默认行为一字不变**：返回的是同一个常量对象，按标识相等）
 *   - 设了合法值  → 用它做字符主预算（行数预算按同比例缩放）
 *   - 设了非法值  → 保留默认并在 reason 里写明（与 `PIFORGE_HOST_HEAP` 同样的宽松策略）
 *
 * 只影响"模型看到的工具输出长度"这一条路径，不动前缀 / 工具定义 / 系统提示词。
 */
export interface ToolOutputCharsSetting {
  maxChars: number;
  source: "default" | "env" | "env_invalid";
  reason: string;
}

/** 允许范围：太小会把正常输出切碎，太大等于没开；超出即视为非法值。 */
const MIN_CHARS = 500;
const MAX_CHARS = 200_000;

export function resolveToolOutputChars(env: Record<string, string | undefined> = process.env): ToolOutputCharsSetting {
  const raw = env.PIFORGE_TOOL_OUTPUT_CHARS?.trim();
  if (!raw) return { maxChars: DEFAULT_MAX_CHARS, source: "default", reason: `默认 ${DEFAULT_MAX_CHARS} 字符` };
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_CHARS || parsed > MAX_CHARS) {
    return {
      maxChars: DEFAULT_MAX_CHARS,
      source: "env_invalid",
      reason: `PIFORGE_TOOL_OUTPUT_CHARS="${raw}" 不是 ${MIN_CHARS}–${MAX_CHARS} 的数字，保留默认 ${DEFAULT_MAX_CHARS}`,
    };
  }
  const maxChars = Math.floor(parsed);
  return { maxChars, source: "env", reason: `PIFORGE_TOOL_OUTPUT_CHARS=${maxChars}` };
}

/**
 * 把新的字符上限套到一份预算上：头/尾配额按比例缩放（保留 head-tail 的语义）。
 * `maxChars` 与预算一致时**原样返回同一个对象**（默认路径零开销、零差异）。
 */
export function withCharsLimit(budget: ToolOutputBudget, maxChars: number): ToolOutputBudget {
  if (maxChars === budget.maxChars) return budget;
  const ratio = maxChars / budget.maxChars;
  const scale = (value: number, min: number) => Math.max(min, Math.floor(value * ratio));
  const headChars = scale(budget.headChars, 100);
  const tailChars = budget.tailChars > 0 ? scale(budget.tailChars, 100) : 0;
  return {
    ...budget,
    maxChars,
    maxBytes: Math.min(budget.maxBytes, maxChars),
    headChars,
    tailChars,
    // 行数也跟着缩放：只改字符不改行数时，长行日志会先撞行数上限。
    maxLines: Math.max(10, Math.floor(budget.maxLines * ratio)),
    headLines: Math.max(5, Math.floor(budget.headLines * ratio)),
    tailLines: budget.tailLines > 0 ? Math.max(5, Math.floor(budget.tailLines * ratio)) : 0,
  };
}

/** 当前生效的预算（工具名 + 环境变量）；开关关闭时与常量**同一个对象**。 */
export function toolOutputBudget(
  toolName: string | undefined,
  env: Record<string, string | undefined> = process.env,
): ToolOutputBudget {
  const base = toolName && FILE_CONTENT_TOOLS.has(toolName) ? READ_TOOL_OUTPUT_BUDGET : DEFAULT_TOOL_OUTPUT_BUDGET;
  const setting = resolveToolOutputChars(env);
  // 默认路径直接返回各自档位的常量：DEFAULT_MAX_CHARS 只定义「常规工具」的额度，
  // 不能把 read 的 7 600/6 000/1 600 档位按比例放大（那会让 read 从 240 行变成 1 440 行）。
  if (setting.source === "default") return base;
  return withCharsLimit(base, setting.maxChars);
}

/** pi 自己给的分页提示，截断时必须原样保留在末尾。 */
const PAGINATION_HINT = /^\[.*(?:Use offset=|more lines in file).*\]$/i;

/** 要求的统一截断说明：明确写出截断了多少行 / 多少字符。 */
export function truncationNotice(totalLines: number, budget: ToolOutputBudget, omittedChars = 0): string {
  const kept =
    budget.strategy === "head-tail" && budget.tailChars > 0
      ? `已保留前 ${budget.headChars} 字符 + 后 ${budget.tailChars} 字符`
      : `已保留前 ${budget.headChars} 字符`;
  const omitted = omittedChars > 0 ? ` / ${omittedChars} 字符` : "";
  return `[...已截断 ${totalLines} 行${omitted}...]（${kept}）`;
}

/** 要求的续读引导。只在本工具输出被截断时出现，稳态零 token 成本。 */
export const TRUNCATION_HINT =
  "不要逐条续读：用一次 codemode 脚本批量 grep/sed 多处，一次取完；或用 tool_history_get 按 offset/limit 翻页。";

export interface ToolOutputTruncation {
  /** 交给模型的文本（未截断时与入参完全一致）。 */
  text: string;
  truncated: boolean;
  totalLines: number;
  /** 实际保留的内容行数（不含说明行）。 */
  keptLines: number;
  /** 是否命中行数上限（否则是字节上限）。 */
  truncatedBy: "lines" | "chars" | null;
}

export function countTextLines(text: string): number {
  if (!text) return 0;
  const newlines = (text.match(/\n/g) ?? []).length;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

export function exceedsToolOutputBudget(
  text: string,
  budget: ToolOutputBudget = DEFAULT_TOOL_OUTPUT_BUDGET,
): boolean {
  return text.length > budget.maxChars || countTextLines(text) > budget.maxLines;
}

/**
 * 按预算裁剪。幂等：对已经裁剪过的文本再调一次不会叠加说明块。
 */
export function truncateToolOutput(
  text: string,
  budget: ToolOutputBudget = DEFAULT_TOOL_OUTPUT_BUDGET,
): ToolOutputTruncation {
  const totalLines = countTextLines(text);
  // 幂等：已裁剪过的输出不再二次裁剪，否则说明块会一层层叠加。
  if (text.includes(TRUNCATION_HINT)) {
    return { text, truncated: true, totalLines, keptLines: totalLines, truncatedBy: null };
  }
  if (text.length <= budget.maxChars && totalLines <= budget.maxLines) {
    return {
      text,
      truncated: false,
      totalLines,
      keptLines: totalLines,
      truncatedBy: null,
    };
  }
  const truncatedBy: "lines" | "chars" = text.length > budget.maxChars ? "chars" : "lines";

  const all = text.split(/\r?\n/);
  // 末尾换行会 split 出一个空串，别把它当内容行。
  if (all.length > 1 && all[all.length - 1] === "") all.pop();

  /** pi 的分页提示必须活到最后，否则模型失去"继续读"的入口。 */
  let paginationHint: string | null = null;
  for (let index = all.length - 1; index >= Math.max(0, all.length - 3); index -= 1) {
    const line = all[index]?.trim() ?? "";
    if (PAGINATION_HINT.test(line)) {
      paginationHint = line;
      all.splice(index, 1);
      break;
    }
  }

  const body = all.join("\n");
  const headChars = Math.max(0, budget.headChars);
  const tailChars = budget.strategy === "head-tail" ? Math.max(0, budget.tailChars) : 0;
  const omittedChars = Math.max(0, body.length - headChars - tailChars);

  // 说明块固定占位，正文按剩余额度取；单行超长（一行 40KB 的 JSON）也不会把说明切没。
  const notice = `${truncationNotice(totalLines, budget, omittedChars)}\n${TRUNCATION_HINT}`;
  const headText = lineAlignedSlice(body, 0, headChars);
  const tailText = tailChars > 0 ? lineAlignedSlice(body, Math.max(0, body.length - tailChars), body.length) : "";

  const blocks: string[] = [headText, notice];
  if (paginationHint) blocks.push(paginationHint);
  if (tailText) blocks.push(tailText);
  const composed = blocks.filter((block) => block.length > 0).join("\n\n");

  return {
    text: composed,
    truncated: true,
    totalLines,
    keptLines: countTextLines(headText) + (tailText ? countTextLines(tailText) : 0),
    truncatedBy,
  };
}

/** 按字符窗口取子串，并向行边界回退（避免把一行代码切两半）。 */
function lineAlignedSlice(text: string, start: number, end: number): string {
  if (start <= 0 && end >= text.length) return text;
  let from = Math.min(start, text.length);
  if (from > 0) {
    const newline = text.indexOf("\n", from);
    if (newline >= 0) from = newline + 1;
  }
  let to = Math.min(end, text.length);
  if (to < text.length) {
    const newline = text.lastIndexOf("\n", to);
    if (newline > from) to = newline;
  }
  return text.slice(from, Math.max(from, to));
}

/** 供 `tool-outputs.ts` 复用：判断是否需要走"落盘 + 预览"路径。 */
export function shouldTrimToolOutput(
  text: string,
  budget: ToolOutputBudget = DEFAULT_TOOL_OUTPUT_BUDGET,
): boolean {
  return exceedsToolOutputBudget(text, budget);
}
