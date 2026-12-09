/**
 * 协作是否退化的度量。
 *
 * 一个明确的用法约束：seatShare 不作 KPI。它一旦被当成绩效，就会为了凑派活而派活
 * （把一件小事拆给三个席位，墙钟反而更长）。这里只用它发现「退化成单 Agent」，
 * 结果好坏看两个量：同类改动的墙钟中位数、缺陷逃逸率。
 */
export interface TurnSample {
  mode: "collab" | "solo";
  startedAt: number;
  endedAt: number;
  /** 本轮把活交给席位的次数（assign / 入队都算）。 */
  seatHandoffs: number;
  /** Director 自己调写工具的次数：权限接上了就应当恒为 0。 */
  directorWrites: number;
}

export interface CollabMetrics {
  turns: number;
  /** 有席位参与的轮次占比。 */
  seatShare: number;
  soloShare: number;
  medianWallMs: { collab: number; solo: number };
  /** directorWrites > 0 的轮次：权限没接上的硬证据。 */
  policyLeaks: number;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

function ratio(part: number, whole: number): number {
  if (whole === 0) return 0;
  return Math.round((part / whole) * 100) / 100;
}

export function summarizeTurns(samples: readonly TurnSample[]): CollabMetrics {
  const turns = samples.length;
  const withSeats = samples.filter((sample) => sample.seatHandoffs > 0).length;
  const solo = samples.filter((sample) => sample.mode === "solo").length;
  return {
    turns,
    seatShare: ratio(withSeats, turns),
    soloShare: ratio(solo, turns),
    medianWallMs: {
      collab: median(samples.filter((sample) => sample.mode === "collab").map((s) => s.endedAt - s.startedAt)),
      solo: median(samples.filter((sample) => sample.mode === "solo").map((s) => s.endedAt - s.startedAt)),
    },
    policyLeaks: samples.filter((sample) => sample.directorWrites > 0).length,
  };
}

export type DegradationReason = "policy-leak" | "single-agent";

export interface DegradationAlert {
  reason: DegradationReason;
  detail: string;
}

const MIN_TURNS_FOR_SHARE = 5;

/**
 * 只在两种情况下告警，其余一律安静：
 *   1. 权限漏了（Director 写过文件）—— 先报这个，它让后面所有指标都失去意义；
 *   2. 连续足够多轮一次都没派出去 —— 这就是初始故障的复现。
 * 样本太少时不报：第 1 轮没派活很可能是真的没什么可派。
 */
export function degradationAlert(metrics: CollabMetrics): DegradationAlert | null {
  if (metrics.policyLeaks > 0) {
    return {
      reason: "policy-leak",
      detail: "有 " + metrics.policyLeaks + " 轮 Director 自己改了文件：工具裁剪没接上，先修权限再看别的。",
    };
  }
  if (metrics.turns >= MIN_TURNS_FOR_SHARE && metrics.seatShare === 0) {
    return {
      reason: "single-agent",
      detail: metrics.turns + " 轮里一次都没把活交给席位：协作已经退化成单 Agent。",
    };
  }
  return null;
}
