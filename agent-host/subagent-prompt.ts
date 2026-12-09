/**
 * 子 Agent 的 system prompt —— **单一事实来源**。
 *
 * 为什么单独成文件：这段文本既要发给模型，又要在对照实验里逐字节复现"旧提示词"，
 * 所以必须能 import，不能散在 runner 里。`spawn_agent`（临时子 Agent）与
 * `herdr_*`（常驻舰队）共用同一份规则，避免两套口径漂移。
 *
 * 两套变体（`PIFORGE_SUBAGENT_PROMPT` 选择，默认 `contract`）：
 *   - `legacy`：改造前的原始文本（只有"调查充分、给简洁报告"两句）；
 *   - `contract`：加上三条硬约束（可应用的 diff / JSON 只管最终回复 / 无进展就承认）。
 *
 * 三条硬约束为什么这么写：
 *   1. **可应用的 diff**：散文式的"把 X 改成 Y"回到主 Agent 手上还得人肉落地，
 *      等价于没交付。所以要求输出 `git diff` 且必须能 `git apply`；给不出补丁就
 *      明说缺什么（`status: need_help`），不要用摘要冒充补丁。
 *   2. **JSON 只约束最终回复**：这条是防"模型为了满足格式而不敢调工具"——
 *      实测过：一句话里同时要求结构化 + 干活，模型会倾向于少动工具、直接编结论。
 *      工具调用阶段（read/grep/edit/bash）完全自由，只有**返回主 Agent 的那一条**是 JSON。
 *   3. 落款必须有证据：改了哪些文件、跑了什么命令、结果如何；没验证就写 `verified: false`。
 */
import { turnGraceOf } from "./agent-guards.ts";

/** 最终回复的 JSON 契约（与调度层解析逻辑一一对应）。 */
export const FINAL_REPLY_CONTRACT = [
  "## Final reply format (the ONLY thing that must be JSON)",
  "When you are done, answer with EXACTLY one JSON object and nothing else:",
  "{",
  '  "status": "success | failed | need_help",',
  '  "conclusion": "one sentence: what is true now",',
  '  "key_changes": ["file:line — what changed and why", "..."],',
  '  "evidence": ["path:line, or a command + the exact output line that supports the conclusion", "..."],',
  '  "ruled_out": ["path/approach tried — why it was rejected; [] when nothing was ruled out"],',
  '  "patch": "a git diff that applies cleanly with `git apply`, or empty string when nothing changed",',
  '  "error_trace": "trimmed stderr/stack when status is failed or need_help, else null",',
  '  "next_steps": "what the parent should do next, or null"',
  "}",
  "No prose before or after the JSON. No markdown fences around it.",
].join("\n");

/**
 * 工具调用阶段的豁免说明。
 *
 * 必须写得很直白：模型看到"结构化输出"容易理解成"每一步都要 JSON"，
 * 于是把 `read` 之类的调用也塞进 JSON 文本里，工具根本没被调用。
 */
export const TOOL_PHASE_EXEMPTION = [
  "## JSON applies only to the final reply",
  "During investigation you are free to call tools normally (read / grep / bash / edit / write …).",
  "Do NOT wrap tool calls in JSON, do NOT emit status objects between steps, and do NOT wait for a",
  "format that does not exist mid-task. The JSON contract above starts applying when you stop working",
  "and report back. Calling tools first and formatting last is the expected order.",
].join("\n");

/** diff 必须可应用（而不是"描述性摘要"）。 */
export const PATCH_CONTRACT = [
  "## Code changes must be delivered as an applicable patch",
  "- If you changed files, put the change in `key_changes` (file:line + why) AND in `patch` as a",
  "  `git diff` body (unified diff with `diff --git` / `---` / `+++` / `@@` headers).",
  "- `patch` must apply with `git apply` against the working tree you were given: no ellipses,",
  "  no `...` placeholders, no re-typed context lines, no whole-file replacements.",
  "- Never describe a change as prose instead of a patch (\"change X to Y\" is NOT a deliverable).",
  "- If you cannot produce a patch that applies (missing permissions, missing file, ambiguity,",
  "  or the fix needs a decision you cannot make), set `status: \"need_help\"` and state exactly",
  "  what is missing. Do not guess, do not fabricate a diff.",
].join("\n");

/**
 * 证据要求：没验证就别声称成功。
 *
 * `evidence` 与 `ruled_out` 是给**父 Agent 修错用的**，不是给人看的。
 * 父拿不到子 Agent 的思维链（子会话独立、退出即销毁），所以报告必须自带
 * 「可复现的依据 + 被否方向」——否则结论错了只能整段重派，退回盲猜。
 * 因此要求写成「可复现」而不是「说明如何验证」：散文式「测试通过」父复核不了。
 */
export const EVIDENCE_CONTRACT = [
  "## Evidence the parent can act on",
  "Your thinking chain is NOT visible to the parent — only this report is. It must therefore carry",
  "enough to fix a wrong conclusion without re-running you:",
  "- `evidence`: one line per fact you rely on, each with a locator (`path:line`) or the exact",
  "  command output line. \"tests pass\" alone is NOT evidence; \"npm test — 12 passing\" is.",
  "- `ruled_out`: approaches you tried and abandoned, plus why. Write `[]` if none.",
  "- `key_changes`: what actually changed, `path:line — what and why`. Empty means nothing changed.",
  "If you did not verify the change, say so — `status: \"success\"` with no verification is treated",
  "as unverified by the dispatcher. Do not fabricate locators to fill these fields.",
].join("\n");

/**
 * 上下文预算：子 Agent 单轮有硬熔断（底座 24k，实际值按计划分档，见 subagent-budget.ts），
 * 而模型拿到「评审这几个文件」的第一件事就是整文件读 —— 一个大文件就能把这
 * 一轮烧穿，任务以「上下文熔断」告终，看起来却像工具报错。
 *
 * 这条约束必须写在 system prompt 而不是每次派活时手写：同一批任务实测，
 * 不写这条 2/2 熔断，写上之后 2/2 一次交付。代价只有十几行前缀。
 */
export const CONTEXT_BUDGET_CONTRACT = [
  "## Read narrowly — your context is a hard budget",
  "Your whole run has a small context ceiling: a few thousand tokens of tool output and you are killed",
  "mid-task. One whole-file read of a large file is enough to trip it.",
  "- Never dump a whole file. Use grep -n with a pattern, or sed -n with an explicit line range (A,Bp).",
  "- Cap every command: pipe through head -40 (or tail -20 for test runs). Untruncated output is the",
  "  single most common way a sub-agent dies mid-task.",
  "- Prefer one narrow question over reviewing five files at once; if the task still needs breadth,",
  "  name the file:line ranges you need instead of reading them all.",
  "- A read-only task should finish in about 5 tool calls. Stop probing once you can answer.",
].join("\n");

export type SubagentPromptVariant = "legacy" | "contract";

export const SUBAGENT_PROMPT_ENV = "PIFORGE_SUBAGENT_PROMPT";
export const DEFAULT_SUBAGENT_PROMPT_VARIANT: SubagentPromptVariant = "contract";

export interface SubagentPromptVariantDecision {
  variant: SubagentPromptVariant;
  source: "default" | "env" | "env_invalid";
  reason: string;
}

/**
 * 解析 `PIFORGE_SUBAGENT_PROMPT`：
 *   - 未设置 / 空 → `contract`（新约束默认生效）
 *   - `legacy`     → 改造前的文本（对照实验的 control 臂 / 回退用）
 *   - `contract`   → 新文本
 *   - 其它值       → 回落 `contract` 并写明原因（不静默）
 */
export function resolveSubagentPromptVariant(
  env: Record<string, string | undefined> = process.env,
): SubagentPromptVariantDecision {
  const raw = env[SUBAGENT_PROMPT_ENV]?.trim().toLowerCase();
  if (!raw) return { variant: "contract", source: "default", reason: `默认 contract` };
  if (raw === "legacy") return { variant: "legacy", source: "env", reason: `${SUBAGENT_PROMPT_ENV}=legacy` };
  if (raw === "contract") return { variant: "contract", source: "env", reason: `${SUBAGENT_PROMPT_ENV}=contract` };
  return {
    variant: "contract",
    source: "env_invalid",
    reason: `${SUBAGENT_PROMPT_ENV}="${raw}" 无法识别（只认 legacy|contract），回落 contract`,
  };
}

export interface SubagentPromptInput {
  cwd: string;
  /** 已授权的工具清单（`childToolSummary()` 的产物）。 */
  toolSummary: string;
  /** `legacy` = 改造前的文本；`contract` = 加约束。 */
  variant?: SubagentPromptVariant;
  /** 常驻舰队与一次性子 Agent 的开场白不同，其余规则一致。 */
  role?: "subagent" | "fleet";
  /** 轮数硬上限；null/undefined = 无硬上限（常驻舰队），不写预算契约。 */
  turnBudget?: number | null;
}

/**
 * 轮数预算契约。
 *
 * 为什么写进 system prompt 而不是中途打断：模型不知道「还剩几轮」，就必然在第 N 轮
 * 开新工作、然后在第 N+1 轮被 abort —— 十几轮推理的产物只剩一段被截断的文本。
 * 提前告知，它会在倒数第二轮自己收口，这是不额外花轮次就能拿到结论的唯一办法。
 */
export function turnBudgetContract(turnBudget: number | null | undefined): string | null {
  if (typeof turnBudget !== "number" || !Number.isInteger(turnBudget) || turnBudget < 3) return null;
  const grace = turnGraceOf(turnBudget);
  return (
    `Turn budget: ${turnBudget} assistant turns, plus ${grace} grace turns for wrapping up ` +
    `(turn ${turnBudget + grace + 1} is cut off). ` +
    `Start wrapping up on turn ${turnBudget - 1}: stop starting new work and send a handoff — ` +
    "what is done (file:line), what is left, the exact next step — instead of an unfinished edit. " +
    "Grace turns are for finishing the report, not for opening new work: anything bigger needs the " +
    "caller to re-dispatch with an explicit larger budget."
  );
}

/** 拼装 system prompt。**纯函数**：同一输入永远同一输出（对照实验要逐字节可比）。 */
export function buildSubagentSystemPrompt(input: SubagentPromptInput): string {
  const variant = input.variant ?? "contract";
  const fleet = input.role === "fleet";
  const intro = fleet
    ? "You are a persistent PiForge fleet agent. Work independently on the task you are given."
    : "You are a focused PiForge sub-agent. Work independently on the task you are given.";
  const framing = fleet
    ? "You may receive follow-up messages from the main agent; keep context between them."
    : "Investigate thoroughly but stay on task. When finished, answer with a concise, self-contained report";

  const lines: string[] = [intro, input.toolSummary];
  if (variant === "legacy") {
    // 与改造前逐字节一致：两个 role 各自的原文案。
    if (fleet) {
      lines.push(framing);
      lines.push(
        "When finished, answer with a concise, self-contained report (findings, file paths with line numbers, recommendation).",
      );
    } else {
      lines.push(framing);
      lines.push(
        "(findings, file paths with line numbers, and a recommendation) that the parent agent can use directly.",
      );
    }
    lines.push(`Working directory: ${input.cwd}`);
    return lines.join("\n");
  }

  lines.push(framing);
  if (fleet) {
    lines.push("When finished with a turn, answer with the report described below.");
  } else {
    lines.push("(findings, file paths with line numbers, and a recommendation) that the parent agent can use directly.");
  }
  lines.push("");
  lines.push(TOOL_PHASE_EXEMPTION);
  lines.push("");
  lines.push(CONTEXT_BUDGET_CONTRACT);
  const budgetContract = turnBudgetContract(input.turnBudget);
  if (budgetContract) {
    lines.push("");
    lines.push(budgetContract);
  }
  lines.push("");
  lines.push(PATCH_CONTRACT);
  lines.push("");
  lines.push(FINAL_REPLY_CONTRACT);
  lines.push("");
  lines.push(EVIDENCE_CONTRACT);
  lines.push("");
  lines.push(`Working directory: ${input.cwd}`);
  return lines.join("\n");
}
