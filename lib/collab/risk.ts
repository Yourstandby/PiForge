/**
 * 风险分级：只决定「要不要找人复核」，不决定「能不能自己干」。
 *
 * 放在 lib/collab 而不是 agent-host：Gate（浏览器侧）与 Host 必须读同一份清单，
 * 否则面板说「低危」、Host 说「高危」，两边永远对不上。本文件必须保持零 Node 依赖。
 *
 * 和 change-scope 的 HOT_PATH_GLOBS 是两份清单，别合并：
 *   - 热文件回答「能不能同时动手」（并发撞车）；
 *   - 这份回答「改完之后要不要第二双眼睛」（缺陷逃逸）。
 * package.json 两边都在，是因为它既会撞车也确实需要复核，不是共用偷懒。
 *
 * 判据都是机制信号，不是逐文件白名单：新区域只在对应类别里加一行 glob，
 * 而那一行本身的改动要过 gate —— 否则清单会悄悄长成「什么都要审」，等于全员阻塞。
 */
export const RISK_TIERS = ["low", "high"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

export type RiskSignalCode = "contract" | "release-surface" | "generated";

export const RISK_SIGNALS: ReadonlyArray<{ code: RiskSignalCode; globs: readonly string[]; note: string }> = [
  { code: "contract", globs: ["contract/**"], note: "共享契约：动一处，所有会话与席位的假设一起变" },
  {
    code: "release-surface",
    globs: [
      "package.json",
      "package-lock.json",
      "electron-builder.yml",
      "build/**",
      ".github/workflows/**",
      "scripts/**",
    ],
    note: "构建与发布面：出错时影响的是打包产物和发布流程",
  },
  {
    code: "generated",
    globs: ["out/**", "release/**", "**/*.generated.ts", "**/migrations/**"],
    note: "生成物与迁移：手改一次会在下次生成时被冲掉",
  },
];

const globCache = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached) return cached;
  const normalized = glob.replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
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
    out += ".*+?^$()[]{}|".includes(ch) ? "\\" + ch : ch;
  }
  const re = new RegExp("^" + out + "$");
  globCache.set(glob, re);
  return re;
}

/** 与 change-scope 同源的最小 glob：** / * / ?，零运行时依赖。 */
export function matchRiskGlob(file: string, glob: string): boolean {
  return globToRegExp(glob).test(file.replace(/^\.\//, ""));
}

export interface RiskReason {
  code: RiskSignalCode;
  note: string;
  files: string[];
}

export interface RiskAssessment {
  tier: RiskTier;
  reasons: RiskReason[];
}

export function assessRisk(files: readonly string[]): RiskAssessment {
  const reasons: RiskReason[] = [];
  for (const signal of RISK_SIGNALS) {
    const hit = files.filter((file) => signal.globs.some((glob) => matchRiskGlob(file, glob)));
    if (hit.length > 0) reasons.push({ code: signal.code, note: signal.note, files: [...new Set(hit)].sort() });
  }
  return { tier: reasons.length > 0 ? "high" : "low", reasons };
}

/**
 * 要不要补一次席位复核。
 *
 * 只有 solo 产物 + 高危才要：协作模式下 writer 已经不等于 reviewer，再要求一次
 * 就是把同一件事审两遍。单 Agent 的低危产物允许通过，但要在 Gate 上留一条
 * 「本轮未经席位」—— 可见，而不是静默。
 */
export function needsSeatReview(input: { tier: RiskTier; mode: "collab" | "solo" }): boolean {
  return input.mode === "solo" && input.tier === "high";
}

/** QA 补审的任务书：自含，别让复核席位睁眼只看到一句「审一下」。 */
export function reviewBriefing(input: { sha: string; assessment: RiskAssessment }): string {
  const lines = [
    '你是协作面板的「QA」席位（回归 · 闸门）。本次是补审：产物来自 solo 泳道，未经席位复核。',
    '待审 commit：' + input.sha + '。',
    '风险信号：',
    ...input.assessment.reasons.map(
      (reason) => '- ' + reason.code + '（' + reason.note + '）：' + reason.files.slice(0, 6).join('、'),
    ),
    '做法：逐条核对改动是否只落在声明范围内；跑一遍相关验证；结论 post 回 board（refs 写 review:' + input.sha + '）。',
    '发现越界或缺失就 post question 等人放行，不要自己改代码。',
  ];
  return lines.join("\n");
}
