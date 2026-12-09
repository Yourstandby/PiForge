/**
 * solo 泳道收尾时的三段回灌：机械段 / 自述段 / 交叉校验。
 *
 * 为什么不能只让模型「总结一下刚才干了什么」：那是执行者的自我报告，而主线的
 * 验收全建立在这份输入上。一旦自述可以自由发挥，provenance 门禁等于绕过 ——
 * 改了什么、绿没绿、碰了哪些文件，都得由 Host 从 git 与 verify 的退出码里取。
 *
 * 三段缺任何一段都不收：缺口宁可退回泳道重跑，也不能让主线在「大概改了点东西」
 * 的基础上验收。
 */
export interface SoloVerify {
  command: string;
  exitCode: number;
  durationMs: number;
}

export interface SoloDiff {
  sha: string;
  /** git diff --numstat 里的真实文件集。 */
  files: readonly string[];
  insertions: number;
  deletions: number;
  /** 中立 runner 在干净 worktree 上的结果；缺它就不算跑过。 */
  verify?: SoloVerify;
}

export interface SoloNarrative {
  /** 自述碰过的文件：只允许是 diff 的子集。 */
  files?: readonly string[];
  unresolved?: readonly string[];
  risks?: readonly string[];
  /** 一句话汇报（与黑板 summary 上限一致）。 */
  summary?: string;
}

export type HandoffRejectReason = "missing-mine" | "missing-verify" | "scope-mismatch" | "failed-verify";

export interface Handoff {
  ok: true;
  /** 直接写进黑板的正文。 */
  text: string;
  /** solo:<sha>：协作门禁据此判定「未经过席位」。 */
  ref: string;
  summary: string;
  /** verify 红了但人显式承认：红的事实必须写在正文里。 */
  redVerify: boolean;
}

export interface HandoffRejection {
  ok: false;
  reason: HandoffRejectReason;
  detail: string;
}

function bullet(items: readonly string[] | undefined): string {
  if (!items || items.length === 0) return "（无）";
  return items.map((item) => "- " + item).join("\n");
}

/**
 * 生成回灌。allowRedVerify 默认 false：verify 红着回灌会让主线在「测试是绿的」
 * 的错觉里验收；要回灌必须显式承认红色（人点过）。
 */
export function buildSoloHandoff(
  diff: SoloDiff,
  narrative: SoloNarrative,
  options: { allowRedVerify?: boolean; summaryMaxChars?: number } = {},
): Handoff | HandoffRejection {
  if (diff.files.length === 0) {
    return { ok: false, reason: "missing-mine", detail: "没有任何文件改动：这条泳道没干活，不该回灌。" };
  }
  if (!diff.verify) {
    return { ok: false, reason: "missing-verify", detail: "缺中立 runner 的 verify 记录：执行者说的绿不算证据。" };
  }
  const redVerify = diff.verify.exitCode !== 0;
  if (redVerify && !options.allowRedVerify) {
    return {
      ok: false,
      reason: "failed-verify",
      detail: "verify 退出码 " + diff.verify.exitCode + "：要么修，要么显式承认红色再回灌。",
    };
  }

  const declared = narrative.files ?? [];
  const actual = new Set(diff.files);
  const outside = declared.filter((file) => !actual.has(file));
  if (outside.length > 0) {
    return {
      ok: false,
      reason: "scope-mismatch",
      detail: "自述提到但 diff 里没有的文件：" + outside.slice(0, 5).join("、") + "（回灌内容与真实改动不符）。",
    };
  }

  const maxSummary = options.summaryMaxChars ?? 40;
  const summary = (narrative.summary ?? "泳道收尾：" + diff.files.length + " 个文件").slice(0, maxSummary);
  const text = [
    "## 机械段（Host 从 git 与 verify 取，可复核）",
    "- commit：" + diff.sha,
    "- 文件 " + diff.files.length + " 个（+" + diff.insertions + "/-" + diff.deletions + "）：" + diff.files.slice(0, 8).join("、"),
    "- verify：" + diff.verify.command + " 退出码 " + diff.verify.exitCode + "（" + diff.verify.durationMs + "ms）",
    "",
    "## 自述段（执行者写，未经验证）",
    "### 碰过的文件",
    bullet(declared),
    "### 未解决",
    bullet(narrative.unresolved),
    "### 风险",
    bullet(narrative.risks),
    "",
    "## 交叉校验",
    "- 自述文件集属于 diff 文件集：" + (outside.length === 0 ? "通过" : "不符"),
    "- verify：" + (redVerify ? "红色（人已承认）" : "绿色"),
  ].join("\n");

  return { ok: true, text, ref: "solo:" + diff.sha, summary, redVerify };
}
