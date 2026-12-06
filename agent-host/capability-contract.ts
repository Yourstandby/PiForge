/**
 * 能力契约（capability contract）与缺口检测。
 *
 * 设计前提：**「谁干什么」不该由计划里的人事表决定**。任务需要什么能力是事实，
 * 席位是投影 —— 所以这里只描述「这个任务需要什么」，由调度器按需实例化 worker。
 *
 * 两条红线：
 *   1. needs 只接受**失败证据反推**，不接受模型自述（模型会为了「显得能干」多要 MCP，
 *      也会为了省事少要 bash）；
 *   2. 检测结果是**数据**，不是对话。缺口能自动补就补，补不了才升级给人。
 */

/** 能力契约：一条任务声明自己需要什么。缺省 = 只读调研（read/grep/find/ls）。 */
export interface CapabilityContract {
  /** 需要的工具名（bash / write / edit / read / browser_* / mcp__xxx）。 */
  tools: string[];
  /** 需要的 MCP server（名字，不含 mcp__ 前缀）。 */
  mcp: string[];
  /** 需要的 skill。 */
  skills: string[];
}

export const EMPTY_CAPABILITIES: CapabilityContract = { tools: [], mcp: [], skills: [] };

export type CapabilityGap =
  | { kind: "tool"; name: string; evidence: string }
  | { kind: "mcp"; name: string; evidence: string }
  | { kind: "toolchain"; name: string; evidence: string }
  | { kind: "contract"; code: string; evidence: string };

export interface RepairPlan {
  /** 缺口合进契约后新增的能力（只含可自动补的部分）。 */
  added: CapabilityContract;
  /** 需要人接手的缺口（装工具链、补契约、加 MCP）。 */
  manual: CapabilityGap[];
  /** true = 值得带着新能力重试一次；false = 自动补不了。 */
  repairable: boolean;
}

function uniqueStrings(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || out.includes(text)) continue;
    out.push(text);
  }
  return out;
}

/**
 * 解析契约里的 needs。宽容：缺字段就给空集，类型不对才报错。
 * 不合法时返回 code，由调用方决定是「当作没有需求」还是「拒绝派活」——
 * 契约里写了 needs 却解析不了的，必须拒绝，否则等于静默降级成没需求。
 */
export function parseCapabilityContract(
  raw: unknown,
): { ok: true; contract: CapabilityContract } | { ok: false; code: string; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, contract: EMPTY_CAPABILITIES };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "E_NEEDS_SHAPE", reason: "needs 必须是对象" };
  }
  const source = raw as Record<string, unknown>;
  const pick = (key: string): string[] | { error: string } => {
    const value = source[key];
    if (value === undefined) return [];
    if (!Array.isArray(value)) return { error: key + " 必须是字符串数组" };
    return uniqueStrings(value);
  };
  const tools = pick("tools");
  if (!Array.isArray(tools)) return { ok: false, code: "E_NEEDS_SHAPE", reason: tools.error };
  const mcp = pick("mcp");
  if (!Array.isArray(mcp)) return { ok: false, code: "E_NEEDS_SHAPE", reason: mcp.error };
  const skills = pick("skills");
  if (!Array.isArray(skills)) return { ok: false, code: "E_NEEDS_SHAPE", reason: skills.error };
  return { ok: true, contract: { tools, mcp, skills } };
}

/** 合并两份契约（并集、去重、保持顺序）。 */
export function mergeCapabilities(
  base: CapabilityContract,
  extra: Partial<CapabilityContract>,
): CapabilityContract {
  return {
    tools: uniqueStrings([...base.tools, ...(extra.tools ?? [])]),
    mcp: uniqueStrings([...base.mcp, ...(extra.mcp ?? [])]),
    skills: uniqueStrings([...base.skills, ...(extra.skills ?? [])]),
  };
}

function excerpt(text: string, index: number, length = 160): string {
  const start = Math.max(0, index - 60);
  return text.slice(start, start + length).replace(/\s+/g, " ").trim();
}

/** 从一段错误/输出里挖缺口。只认确定性证据，不猜。 */
export function detectCapabilityGaps(text: string): CapabilityGap[] {
  const haystack = typeof text === "string" ? text : String(text ?? "");
  if (!haystack.trim()) return [];
  const gaps: CapabilityGap[] = [];
  const keyOf = (gap: CapabilityGap): string =>
    gap.kind === "contract" ? "contract:" + gap.code : gap.kind + ":" + gap.name;
  const push = (gap: CapabilityGap) => {
    const key = keyOf(gap);
    if (gaps.some((item) => keyOf(item) === key)) return;
    gaps.push(gap);
  };

  // 1) 工具没授权：PERMISSION_MISSING / not granted / E_TOOL_NOT_GRANTED
  const permissionPattern = /(PERMISSION_MISSING|E_TOOL_NOT_GRANTED|is not granted|tool not granted)/i;
  const permission = permissionPattern.exec(haystack);
  if (permission) {
    const around = excerpt(haystack, permission.index);
    // 顺序很重要："tool error: PERMISSION_MISSING" 里的 "tool" 不是工具名。
    // 先认显式的 tool=NAME / tool: NAME，再退到 "NAME is not granted"，最后才认 "tool NAME"。
    const candidates = [
      /tool\s*[=:]\s*["']?([A-Za-z0-9_.:-]+)/i.exec(around),
      /["']([A-Za-z0-9_.:-]+)["']\s*(?:is\s*)?not granted/i.exec(around),
      /tool["']?\s+([A-Za-z0-9_.:-]+)/i.exec(around),
    ];
    const NOISE = new Set(["error", "not", "is", "was", "missing", "granted", "denied"]);
    for (const named of candidates) {
      const name = (named?.[1] ?? "").replace(/[.,;:]$/, "");
      if (!name || NOISE.has(name.toLowerCase())) continue;
      push({ kind: "tool", name, evidence: around });
      break;
    }
  }

  // 2) MCP 没连上
  const mcpPattern = /(mcp[^\n]{0,80}(?:not found|not connected|unavailable|E_MCP))/i;
  const mcp = mcpPattern.exec(haystack);
  if (mcp) {
    const around = excerpt(haystack, mcp.index);
    const named = /mcp(?:__|\s+)([A-Za-z0-9_-]+)/i.exec(around);
    push({ kind: "mcp", name: named?.[1] ?? "unknown", evidence: around });
  }

  // 3) 缺二进制（装工具链才能解，自动补不了）
  const missingBin =
    /([A-Za-z0-9_.+-]+): (?:command )?not found/i.exec(haystack) ??
    /["']([A-Za-z0-9_.+-]+)["'] is not recognized as an internal/i.exec(haystack) ??
    /cannot find (?:binary|executable)\s+["']?([A-Za-z0-9_.+-]+)/i.exec(haystack);
  if (missingBin?.[1]) {
    push({ kind: "toolchain", name: missingBin[1], evidence: excerpt(haystack, missingBin.index) });
  }

  // 4) 契约本身缺判据（不是能力问题，但同样是「跑不动」的确定性原因）
  const contractCode = /(E_CONTRACT_MISSING|E_VERIFY_EMPTY|E_NO_SLICES|E_NOT_WHITELISTED)/.exec(haystack);
  if (contractCode?.[1]) {
    push({
      kind: "contract",
      code: contractCode[1],
      evidence: excerpt(haystack, contractCode.index),
    });
  }
  return gaps;
}

/**
 * 把缺口翻译成补能力计划。
 *
 * 只有「工具没授权」和「MCP 没连」是自动可补的（前者改 grants，后者由 Host 拉起连接）；
 * 缺二进制要人装，契约缺判据要人写 —— 这两种直接标 manual，绝不让 loop 空转重试。
 */
export function planCapabilityRepair(gaps: readonly CapabilityGap[]): RepairPlan {
  const added: CapabilityContract = { tools: [], mcp: [], skills: [] };
  const manual: CapabilityGap[] = [];
  for (const gap of gaps) {
    if (gap.kind === "tool") added.tools.push(gap.name);
    else if (gap.kind === "mcp") added.mcp.push(gap.name);
    else manual.push(gap);
  }
  const merged: CapabilityContract = {
    tools: uniqueStrings(added.tools),
    mcp: uniqueStrings(added.mcp),
    skills: [],
  };
  return {
    added: merged,
    manual,
    repairable: merged.tools.length > 0 || merged.mcp.length > 0,
  };
}

/** 派活文本里的一行能力声明：worker 知道自己被授权了什么，不会以为自己是瞎子。 */
export function describeCapabilities(capabilities: CapabilityContract): string {
  const parts: string[] = [];
  if (capabilities.tools.length > 0) parts.push("tools=" + capabilities.tools.join(","));
  if (capabilities.mcp.length > 0) parts.push("mcp=" + capabilities.mcp.join(","));
  if (capabilities.skills.length > 0) parts.push("skills=" + capabilities.skills.join(","));
  return parts.length > 0 ? parts.join(" ") : "tools=(read-only)";
}
