/**
 * 工作区「源」的唯一真源。
 *
 * 这条链上原本有三份硬编码：采集器 push 字符串、说明卡 ABSENT_TEXT 收人话、测试断言那几个字。
 * 代价已经现形了 —— 表里写着 .pi/session.lock（采集器从没 push 过，那条分支永远不渲染），
 * 而同一个 .pi/project.json 在 session-health 的注释里是「仓库还没被接管」，
 * 在说明卡里是「没有 loop 计划」，两句话指的是同一件事，读起来却是两件事。
 *
 * 这里只放三样东西：相对路径、缺失/坏掉时的人话、缺失算哪一档严重度。
 * 本文件必须保持纯净（不能引入 Node 内置模块）：客户端组件与 Host 侧采集器共用同一张表。
 */

/** 会话锁：内容一行 pid 加创建时刻。 */
export const SESSION_LOCK_RELATIVE = ".pi/session.lock";
/** 监督心跳：loop 每个 tick touch 一次。 */
export const BEACON_RELATIVE = ".pi/supervision/last-beat";
/** 工作区自己的 loop 计划。 */
export const PLAN_RELATIVE = ".pi/project.json";

/**
 * 缺失算哪一档：
 *   - idle：这个能力本来就没启用（新工作区、还没开过 loop）。**不亮顶栏**，只进能力面板；
 *   - issue：本来该在却没有。亮顶栏药丸。
 *
 * 为什么 idle 一定不能亮药丸：project.json 只在开过 loop 之后才存在，心跳只在派过活之后
 * 才存在 —— 「文件不存在」对全新工作区是 100% 命中的恒真条件，恒真的告警等于没有告警。
 */
export type MissingLevel = "idle" | "issue";

export interface HealthSourceSpec {
  /** 相对工作区根，posix 分隔。 */
  rel: string;
  /** 文件不存在时算哪一档。 */
  missingLevel: MissingLevel;
  /** 缺失时的人话：只说「影响什么」，路径进 tooltip。 */
  missing: string;
  /** 存在但读不出来 / 已经过期时的人话。坏掉永远是 issue，不看 missingLevel。 */
  broken: string;
}

export const HEALTH_SOURCES: readonly HealthSourceSpec[] = [
  {
    rel: PLAN_RELATIVE,
    missingLevel: "idle",
    missing: "没有 loop 计划：自动跑整个项目那套用不了，手动派活不受影响。",
    broken: "loop 计划读不出来（不是合法 JSON）：自动跑整个项目会直接拒绝。",
  },
  {
    rel: BEACON_RELATIVE,
    missingLevel: "idle",
    missing: "还没有监督心跳：收尾守卫还没跑过（首次派活后才会出现）。",
    broken: "监督心跳坏了或停了：收尾守卫可能已经不再续轮。",
  },
];

export function healthSourceOf(rel: string): HealthSourceSpec | undefined {
  return HEALTH_SOURCES.find((spec) => spec.rel === rel);
}

/** 人话查找。表里没有就退回一句中性的，不让原始路径流进正文。 */
export function healthTextOf(rel: string, kind: "missing" | "broken" = "missing"): string {
  const spec = healthSourceOf(rel);
  if (!spec) return kind === "missing" ? "缺少一个运行期文件。" : "有个运行期文件读不出来。";
  return kind === "missing" ? spec.missing : spec.broken;
}

/** 该源缺失时会不会亮顶栏。 */
export function isMissingAlarming(rel: string): boolean {
  return healthSourceOf(rel)?.missingLevel === "issue";
}
