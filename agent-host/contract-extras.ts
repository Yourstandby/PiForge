/**
 * 契约里「调度可选声明」的读取口。
 *
 * 只收一个字段：`onFailure.goto` —— 这条活过不去时回到哪个任务重做。
 * 其它同类字段（artifacts / approval / needs）各有自己的模块，因为它们的**行为**
 * 不同（产物闸门、人等审、能力账本），硬塞进一个"通用契约读取器"只会让调用点
 * 分不清谁在解释契约。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface GotoRule {
  target: string;
  /** 同一次 run 里最多回退几次。到顶就转 blocked，交给人在计划上看。 */
  maxDepth: number;
}

export const DEFAULT_GOTO_DEPTH = 3;

export function loadGotoRule(cwd: string, taskId: string): GotoRule | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(taskId)) return null;
  const file = join(cwd, ".pi", "tasks", taskId, "contract.json");
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      onFailure?: { goto?: unknown; maxDepth?: unknown };
      slices?: unknown;
    };
    const rule = raw.onFailure;
    const target = String(rule?.goto ?? "").trim();
    if (!target || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(target)) return null;
    const maxDepth = typeof rule?.maxDepth === "number" && Number.isFinite(rule.maxDepth)
      ? Math.max(1, Math.trunc(rule.maxDepth))
      : DEFAULT_GOTO_DEPTH;
    return { target, maxDepth };
  } catch {
    return null;
  }
}
