/** 自动拆解（ormica planner 的思路）：把 requirement 拆成带依赖的任务并落盘成 loop 计划。 */
import { writePlanBundle, type PlanCreateInput, type PlanTaskSpec, type PlanWriteResult } from "./plan-create.ts";

export interface AutoPlanOptions {
  projectId: string;
  requirement: string;
  /** 机器验收命令（默认每个任务共用；自定义拆解可在 task.verify 里覆写）。 */
  verify: string[];
  paths?: string[];
  integrationVerify?: string[];
  tokenCap?: number;
  /** 可插拔模型拆解：给了就用它，不给用内置条目拆分器。 */
  planner?: (requirement: string) => PlanTaskSpec[] | Promise<PlanTaskSpec[]>;
}

/** 按换行 / 分号 / 句号切条目，去掉 "1." "-" 之类的列表前缀。 */
export function splitRequirementItems(requirement: string): string[] {
  return requirement
    .split(/[\n\r]+|\s*[;；]\s*|\s*。\s*/)
    .map((line) => line.replace(/^\s*(?:\d+[.、)]|[-*•])\s*/, "").trim())
    .filter((line) => line.length > 0);
}

export function decomposeRequirement(
  requirement: string,
  verify: readonly string[],
  paths: readonly string[] = [],
): PlanTaskSpec[] {
  const items = splitRequirementItems(requirement);
  const steps = items.length > 0 ? items : [requirement.trim() || "完成任务"];
  return steps.map((item, index) => ({
    taskId: "step-" + (index + 1),
    brief: item,
    paths: [...paths],
    verify: [...verify],
    ...(index === 0 ? {} : { dependsOn: ["step-" + index] }),
  }));
}

/** 一步到位：requirement → 任务 → 校验 → .pi/project.json + 每任务契约。 */
export async function autoPlan(cwd: string, options: AutoPlanOptions): Promise<PlanWriteResult> {
  const tasks = options.planner
    ? await options.planner(options.requirement)
    : decomposeRequirement(options.requirement, options.verify, options.paths ?? []);
  const input: PlanCreateInput = {
    projectId: options.projectId,
    requirement: options.requirement,
    tasks,
    ...(options.integrationVerify === undefined ? {} : { integrationVerify: options.integrationVerify }),
    ...(options.tokenCap === undefined ? {} : { tokenCap: options.tokenCap }),
  };
  return writePlanBundle(cwd, input, { overwrite: true });
}
