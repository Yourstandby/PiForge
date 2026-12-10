/**
 * 任务书（brief）契约 —— 「船长的意图」与「构建规格」必须分开写。
 *
 * Adapted from firstmate's crewmate-brief contract (bin/fm-brief.sh), MIT License,
 * Copyright (c) 2026 Kun Chen. 搬的是**段落职责与判据**，不是代码：那边是 bash 拼模板，
 * 这里是纯函数 + 可测判据。原文出处见 docs/THIRD-PARTY-NOTICES.md。
 *
 * 为什么要分开（这是那条契约里最贵的一条经验）：把「船长说了什么」和「我以为要建什么」
 * 混成一段，会出两种事故 ——
 *   1. 把规格写进意图段，等于偷偷扩大验收标准（验收的人拿它当验收条件，代码却只做了原话）；
 *   2. 把意图写进规格段，worker 看不到原话边界，于是"顺手"做了一批人没要的加固。
 * 所以：intent 段只放人的原话 + 读懂它所需的上下文，**不许**加说话人标签、不许扩写成通用目标；
 * spec 段只放这次要建的东西，并**明确写出**这次不做什么。
 *
 * 交付形态与合并权限是**两个正交维度**（firstmate 的 delivery mode × yolo）：
 *   mode          = canonical（跑全量验收再开 PR）/ direct-pr（改完直接开 PR）/ local-only（只落分支）
 *   mergeAuthority= human（每个合并都要人点头）/ agent（绿灯即可自行合并）
 * 二者都必须在派活时**显式给出**，缺一个就拒绝 —— 猜错一个，代价是一次错误的合并。
 */

export const TASK_DELIVERY_MODES = ["canonical", "direct-pr", "local-only"] as const;
export type TaskDeliveryMode = (typeof TASK_DELIVERY_MODES)[number];

export const MERGE_AUTHORITIES = ["human", "agent"] as const;
export type MergeAuthority = (typeof MERGE_AUTHORITIES)[number];

/** 四个段落。标题固定，判据才认得住；措辞可以变，职责不能。 */
export const BRIEF_SECTIONS = {
  intent: "## 船长的意图",
  spec: "## 构建规格",
  acceptance: "## 验收方式",
  boundaries: "## 安全边界",
} as const;

/** 模板占位符：脚手架没填完就派活，等于让 worker 自己编任务。 */
export const BRIEF_PLACEHOLDERS = ["{TASK}", "{INTENT}", "{SPEC}"] as const;

export interface DeliveryPolicy {
  mode: TaskDeliveryMode;
  mergeAuthority: MergeAuthority;
}

/**
 * 解析交付策略：**拒绝猜值**。
 *
 * 缺 mode 或 mergeAuthority 一律抛 —— 与 firstmate 的 `fm-spawn.sh` 同一条原则：
 * 它消费的每个值都必须由调用方显式给出，脚本不替人假设。
 */
export function resolveDeliveryPolicy(input: {
  mode?: string | null;
  mergeAuthority?: string | null;
}): DeliveryPolicy {
  const mode = String(input.mode ?? "").trim();
  const mergeAuthority = String(input.mergeAuthority ?? "").trim();
  if (!mode) {
    throw new Error(
      "派活缺 delivery mode：显式给 canonical / direct-pr / local-only（缺省猜测会让一次「先本地看看」变成开 PR）",
    );
  }
  if (!(TASK_DELIVERY_MODES as readonly string[]).includes(mode)) {
    throw new Error("delivery mode 必须是 " + TASK_DELIVERY_MODES.join(" / ") + "，收到 " + mode);
  }
  if (!mergeAuthority) {
    throw new Error("派活缺 merge authority：显式给 human / agent（这个值与 delivery mode 正交，不能由它推断）");
  }
  if (!(MERGE_AUTHORITIES as readonly string[]).includes(mergeAuthority)) {
    throw new Error("merge authority 必须是 " + MERGE_AUTHORITIES.join(" / ") + "，收到 " + mergeAuthority);
  }
  return { mode: mode as TaskDeliveryMode, mergeAuthority: mergeAuthority as MergeAuthority };
}

export interface DeliveryPolicyResult {
  policy: DeliveryPolicy;
  /** 是不是调用方显式声明的。false = 按默认走，必须让人看见这件事。 */
  explicit: boolean;
}

/**
 * 当前派活链路用的版本：显式给了就照给，两个都没给就用 canonical + human。
 *
 * 与 resolveDeliveryPolicy 的分工：那个是**硬闸门**（未来的 spawn 必填），这个给
 * 还没接上参数的老链路用。半声明（只给 mode 不给 mergeAuthority）照样抛 ——
 * 半声明比不声明更危险：人以为自己定过合并权限了。
 */
export function deliveryPolicyOrDefault(input: {
  mode?: string | null;
  mergeAuthority?: string | null;
}): DeliveryPolicyResult {
  const mode = String(input.mode ?? "").trim();
  const mergeAuthority = String(input.mergeAuthority ?? "").trim();
  if (mode && mergeAuthority) return { policy: resolveDeliveryPolicy({ mode, mergeAuthority }), explicit: true };
  if (!mode && !mergeAuthority) {
    return { policy: { mode: "canonical", mergeAuthority: "human" }, explicit: false };
  }
  return { policy: resolveDeliveryPolicy({ mode, mergeAuthority }), explicit: false };
}

/** 一行话把交付策略钉进任务文本：worker 与人都能在同一处看到"做完算不算完"。 */
export function describeDeliveryPolicy(resolved: DeliveryPolicyResult): string {
  const { policy, explicit } = resolved;
  const suffix = explicit ? "" : "（未显式声明，按默认；要改就在派活时写清）";
  return "定义完成：" + policy.mode + " / 合并权限：" + policy.mergeAuthority + suffix;
}

/** 每种交付形态的验收口径。三者不同，不许互相顶替。 */
export function definitionOfDone(mode: TaskDeliveryMode): string[] {
  switch (mode) {
    case "canonical":
      return [
        "改完跑完整验收（npm run verify -- --full），输出原样贴回",
        "开 PR，等合并权限方点头后再合",
      ];
    case "direct-pr":
      return [
        "改完跑改动相关验收（npm run verify -- --changed），输出原样贴回",
        "直接开 PR，不额外跑一条独立评审流水线",
      ];
    case "local-only":
      return ["改完停在干净分支上，报「ready in <branch>」，不 push、不开 PR", "由合并权限方决定是否落地"];
    default: {
      const exhaustive: never = mode;
      throw new Error("未知 delivery mode：" + String(exhaustive));
    }
  }
}

export interface TaskBriefInput {
  taskId: string;
  /** 船长自己的原话（可含边界）。不许加说话人标签、不许扩写。 */
  intent: string;
  /** 这次要建什么；必须写清这次不做什么。 */
  spec: string;
  mode: TaskDeliveryMode;
  mergeAuthority: MergeAuthority;
  /** 额外边界（worktree 隔离、不许改判据、不许越界文件）。 */
  boundaries?: readonly string[];
}

/**
 * 生成一份规范 brief。
 *
 * 安全边界默认就带三条 —— 它们不是可选项，是每次派活的底线
 * （worktree 隔离 / 不许改判据 / 不许越出声明路径）。
 */
export function buildTaskBrief(input: TaskBriefInput): string {
  const boundaries = [
    "只改声明过的路径，越界即停止并上报",
    "不许改判据（测试、断言、验收命令）：判据红了就修实现，不能改判分标准",
    "在独立 worktree 里改，不许动主检出",
    ...(input.boundaries ?? []),
  ];
  const lines = [
    "# 任务 " + input.taskId,
    "",
    BRIEF_SECTIONS.intent,
    String(input.intent ?? "").trim(),
    "",
    BRIEF_SECTIONS.spec,
    String(input.spec ?? "").trim(),
    "",
    BRIEF_SECTIONS.acceptance,
    ...definitionOfDone(input.mode).map((item) => "- " + item),
    "- 合并权限：" + (input.mergeAuthority === "agent" ? "agent（绿灯即可自行合并）" : "human（每次合并都要人点头）"),
    "",
    BRIEF_SECTIONS.boundaries,
    ...boundaries.map((item) => "- " + item),
    "",
  ];
  return lines.join("\n");
}

/** 范围扩大词：出现在意图段就是从「原话」变成「我以为」。 */
const SCOPE_CREEPS = ["顺便", "以及类似", "同时还要", "所有类似", "全面", "统一处理", "顺手"];
/** 说话人标签：意图段里带它就说明这段不是人的原话，而是转述。 */
const SPEAKER_LABEL = /^\s*(船长|用户|用户说|产品|Captain|User)\s*[:：]/m;

/**
 * 审计一份 brief，返回**警告**（不阻断）。
 *
 * 为什么不硬拒：现有契约的 brief 是自由文本，一上来就硬拒会把在跑的东西全卡死。
 * 警告进闸门的 warnings 就能被看见，等大家的 brief 都分段了，再谈升级成硬判据。
 *
 * 分段与否决定审计粒度：没分段只报一条「建议按四段组织」，避免对同一份 brief 刷四条噪音。
 */
export function auditSliceBrief(brief: string | undefined | null): string[] {
  const text = String(brief ?? "");
  if (text.trim().length === 0) {
    return ["没写 brief：worker 只能靠切片 id 猜要干什么"];
  }
  const problems: string[] = [];
  const sections = Object.values(BRIEF_SECTIONS);
  const present = sections.filter((title) => text.includes(title));
  if (present.length === 0) {
    return ["没分段：建议按 " + sections.join(" / ") + " 组织（意图与规格混在一起会偷偷扩大验收标准）"];
  }
  if (!text.includes(BRIEF_SECTIONS.intent)) problems.push("缺「船长的意图」段：worker 看不到人的原话与边界");
  if (!text.includes(BRIEF_SECTIONS.spec)) problems.push("缺「构建规格」段：没说清这次要建什么");
  if (!text.includes(BRIEF_SECTIONS.acceptance)) problems.push("缺「验收方式」段：做完算不算完没有判据");
  if (!text.includes(BRIEF_SECTIONS.boundaries)) problems.push("缺「安全边界」段：越界与改判据没有明令禁止");

  const intentStart = text.indexOf(BRIEF_SECTIONS.intent);
  if (intentStart >= 0) {
    const rest = text.slice(intentStart + BRIEF_SECTIONS.intent.length);
    const specAt = rest.indexOf(BRIEF_SECTIONS.spec);
    const intentBody = specAt >= 0 ? rest.slice(0, specAt) : rest;
    if (SPEAKER_LABEL.test(intentBody)) {
      problems.push("意图段里有说话人标签：只放人的原话，转述会被当成验收条件");
    }
    const creep = SCOPE_CREEPS.find((word) => intentBody.includes(word));
    if (creep) problems.push("意图段出现「" + creep + "」：这是把原话扩写成通用目标，范围扩大属于后续任务");
  }
  const placeholder = BRIEF_PLACEHOLDERS.find((token) => text.includes(token));
  if (placeholder) problems.push("残留占位符 " + placeholder + "：脚手架没填完就派活，worker 会自己编任务");
  return problems;
}

/** 任务形状：ship 产出改动，scout 产出报告（不 push、不开 PR）。 */
export const TASK_SHAPES = ["ship", "scout"] as const;
export type TaskShape = (typeof TASK_SHAPES)[number];

/**
 * 解析任务形状：**拒绝猜值**。
 *
 * 为什么必须显式：`scout` 的产物是报告，不占分支、不开 PR。把它当 ship 派出去，
 * worker 会顺手改代码——而人只是想要一份结论。反过来把 ship 当 scout 派，
 * 活干完了却没有可落的改动。两种误判都要重跑一轮。
 */
export function resolveTaskShape(shape?: string | null): TaskShape {
  const value = String(shape ?? "").trim();
  if (!value) throw new Error("派活缺任务形状：显式给 ship / scout（scout 只产出报告，不改代码）");
  if (!(TASK_SHAPES as readonly string[]).includes(value)) {
    throw new Error("任务形状必须是 " + TASK_SHAPES.join(" / ") + "，收到 " + value);
  }
  return value as TaskShape;
}

/** scout 的报告必须写什么：结论、证据、下一步（下一步要能直接派成活）。 */
export const SCOUT_REPORT_SECTIONS = ["结论", "证据", "下一步"] as const;

/** 按形状给验收口径。scout 不看 delivery mode：它根本不交付改动。 */
export function definitionOfDoneForShape(shape: TaskShape, mode: TaskDeliveryMode): string[] {
  if (shape === "scout") {
    return [
      "产出报告 " + SCOUT_REPORT_SECTIONS.join(" / ") + " 三段齐全，落在任务目录的 report.md",
      "不 push、不开 PR、不改代码：报告里能引用的证据（命令与输出）要原样贴",
      "下一步写成能直接派活的粒度（谁改哪个文件、验收命令是什么）",
    ];
  }
  return definitionOfDone(mode);
}

export interface ScoutReport {
  path: string;
  /** 有没有写出「下一步」这一段：没有就不该提升成实现任务。 */
  hasNextStep: boolean;
}

/**
 * scout 能不能提升成 ship。
 *
 * 判据只有两条，都是硬的：报告真的存在过（有路径）、而且写清了下一步。
 * 缺任一条就回去补报告 —— 拿一份没有下一步的报告去派实现，等于让 worker 重新调研一遍。
 */
export function promotionEligible(report: ScoutReport | null | undefined): boolean {
  if (!report) return false;
  return report.path.trim().length > 0 && report.hasNextStep;
}

/** 硬判据版本（给未来的 spawn 闸门用）：有问题就抛，第一个问题原样带出。 */
export function assertTaskBrief(brief: string | undefined | null): void {
  const problems = auditSliceBrief(brief);
  if (problems.length > 0) throw new Error("任务书不合格：" + problems[0]);
}
