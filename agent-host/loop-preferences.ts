/** loop 偏好档位（ormica preferences 的思路）：一句话切换并行度/重试上下文/路由/余量。 */
export type LoopPreference = "balanced" | "cost_saver" | "quality_first" | "fastest";

export interface LoopPreferenceProfile {
  maxParallel: number;
  failureContextLimit: number;
  routerEnabled: boolean;
  reserveTokens: number;
}

export function preferenceProfile(name: LoopPreference): LoopPreferenceProfile {
  switch (name) {
    case "cost_saver":
      return { maxParallel: 1, failureContextLimit: 1, routerEnabled: true, reserveTokens: 100_000 };
    case "quality_first":
      return { maxParallel: 2, failureContextLimit: 3, routerEnabled: true, reserveTokens: 50_000 };
    case "fastest":
      return { maxParallel: 5, failureContextLimit: 1, routerEnabled: false, reserveTokens: 0 };
    default:
      return { maxParallel: 3, failureContextLimit: 1, routerEnabled: false, reserveTokens: 0 };
  }
}
