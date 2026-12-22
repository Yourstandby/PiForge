/**
 * 自适应路由（ormica StigmergicRouter 的思路，默认关）：
 * 按 kind 记候选得分到 .pi/loop-router.json，选择时加权采样 + epsilon 探索 + 分数上限。
 * 单 kind 样本 < ROUTER_MIN_SAMPLES 一律用候选列表第一个（默认固定值），不拿噪声赌。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const ROUTER_EPSILON = 0.05;
export const ROUTER_MAX_STRENGTH = 4;
export const ROUTER_MIN_SAMPLES = 20;

export interface RouterCandidate {
  score: number;
  n: number;
}

export interface RouterState {
  version: 1;
  kinds: Record<string, Record<string, RouterCandidate>>;
}

export function routerPath(cwd: string): string {
  return join(cwd, ".pi", "loop-router.json");
}

export function emptyRouterState(): RouterState {
  return { version: 1, kinds: {} };
}

export function loadRouterState(cwd: string): RouterState {
  const file = routerPath(cwd);
  if (!existsSync(file)) return emptyRouterState();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RouterState>;
    const kinds: RouterState["kinds"] = {};
    for (const [kind, candidates] of Object.entries(raw.kinds ?? {})) {
      if (!candidates || typeof candidates !== "object") continue;
      kinds[kind] = {};
      for (const [name, value] of Object.entries(candidates as Record<string, Partial<RouterCandidate>>)) {
        kinds[kind][name] = {
          score: Number(value?.score ?? 0) || 0,
          n: Math.max(0, Math.trunc(Number(value?.n ?? 0) || 0)),
        };
      }
    }
    return { version: 1, kinds };
  } catch {
    return emptyRouterState();
  }
}

export function saveRouterState(cwd: string, state: RouterState): void {
  const file = routerPath(cwd);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
}

export function kindSamples(state: RouterState, kind: string, candidates: readonly string[]): number {
  const table = state.kinds[kind] ?? {};
  return candidates.reduce((sum, name) => sum + (table[name]?.n ?? 0), 0);
}

export function selectCandidate(
  state: RouterState,
  kind: string,
  candidates: readonly string[],
  rng: () => number = Math.random,
): string {
  if (candidates.length === 0) throw new Error("selectCandidate: 候选列表为空");
  const table = state.kinds[kind] ?? {};
  if (kindSamples(state, kind, candidates) < ROUTER_MIN_SAMPLES) return candidates[0];
  if (rng() < ROUTER_EPSILON) {
    return candidates[Math.min(candidates.length - 1, Math.floor(rng() * candidates.length))];
  }
  const weights = candidates.map((name) => {
    const score = Math.max(0, Math.min(ROUTER_MAX_STRENGTH, table[name]?.score ?? 0));
    return Math.exp(score);
  });
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < candidates.length; i += 1) {
    r -= weights[i];
    if (r <= 0) return candidates[i];
  }
  return candidates[candidates.length - 1];
}

export interface RouteOutcome {
  passed: boolean;
  ms?: number;
  tokens?: number;
}

export function routeReward(outcome: RouteOutcome): number {
  const penalty = Math.min(0.3, (outcome.ms ?? 0) / 600_000 + (outcome.tokens ?? 0) / 1_000_000);
  const reward = (outcome.passed ? 1 : 0) - penalty;
  return Math.max(0, Math.min(1, reward));
}

export function reinforce(
  state: RouterState,
  kind: string,
  candidate: string,
  outcome: RouteOutcome,
): RouterState {
  const table = { ...(state.kinds[kind] ?? {}) };
  const prev = table[candidate] ?? { score: 0, n: 0 };
  const reward = routeReward(outcome);
  const n = prev.n + 1;
  const score = Math.min(ROUTER_MAX_STRENGTH, (prev.score * prev.n + reward) / n);
  table[candidate] = { score, n };
  return { version: 1, kinds: { ...state.kinds, [kind]: table } };
}
