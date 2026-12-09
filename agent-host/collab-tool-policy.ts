/**
 * 角色即权限：把"不要再往下派""不要自己写"从提示词搬进工具集。
 *
 * 背景（docs/collab-routing-design.md）：协作页面里主 Agent 总是自己干活，
 * 因为"派活"只是一句劝告 —— seatBriefing 里写着"本席位的活自己做，不要再往下派"，
 * 但子会话照样拿到 spawn_agent / fleet；Director 也照样拿得到 edit / write / bash。
 * 模型按能力行事，不按文案行事：能力在，它就会自己干。
 *
 * 这里只做一件事：给定角色的全量清单，算出它**不该有**的能力。
 * 真正的裁剪发生在会话创建处（subagents 的 grants / rpc-manager 的 active tools），
 * 所以这些函数必须是纯的，Host 才能在两条通道上共用一份判据。
 */

/** 能改文件的能力。bash 也算：一条 printf 就能写文件，留着它等于没裁。 */
export const WRITE_TOOL_NAMES: readonly string[] = ["edit", "write", "bash", "shell", "patch", "apply_patch"];

/** 能"把活交给别人"的能力：只有 Director 该有。 */
export const DELEGATE_TOOL_NAMES: readonly string[] = ["spawn_agent", "fleet", "orchestrator", "loop_run"];

export type CollabRole = "director" | "seat";

/**
 * Director 能做的一切里，去掉写文件。
 *
 * read / grep / find / ls 保留：路由要先看懂现场，验收也要看 diff。
 * 这不会让它"顺手改一下"——改不了就是改不了。
 */
export function directorTools(tools: readonly string[]): string[] {
  const drop = new Set(WRITE_TOOL_NAMES);
  return tools.filter((name) => !drop.has(name));
}

/**
 * 席位能做的一切里，去掉派活。
 *
 * 套娃是真实事故：席位顺着"director 该派活"的提示再往下派一级，
 * 一条需求能长出三层 agent、烧掉三份 token，最后没人知道活是在哪一层干的。
 */
export function seatTools(tools: readonly string[]): string[] {
  const drop = new Set(DELEGATE_TOOL_NAMES);
  return tools.filter((name) => !drop.has(name));
}

/** 唯一入口：按角色裁剪，顺序保持调用方给的顺序（canonicalToolOrder 只认内容）。 */
export function toolsForRole(role: CollabRole, tools: readonly string[]): string[] {
  return role === "director" ? directorTools(tools) : seatTools(tools);
}

/**
 * 按泳道选工具：协作 lane 里的 Director 不该有写文件能力，其他会话原样返回。
 * 单独一个函数是因为它会在每次应用工具集时被调用（唯一的出口），
 * 让"是否裁剪"这件事可测，而不是埋在 rpc-manager 的分支里。
 */
export function selectLaneTools(mode: "solo" | "collab", tools: readonly string[]): string[] {
  return mode === "collab" ? directorTools(tools) : [...tools];
}

/** 裁剪是否真的改变了能力面：用来断言"接线接上了"，而不是只测了个纯函数。 */
export function policyEvidence(role: CollabRole, tools: readonly string[]): { before: number; after: number; removed: string[] } {
  const after = toolsForRole(role, tools);
  const kept = new Set(after);
  return { before: tools.length, after: after.length, removed: tools.filter((name) => !kept.has(name)) };
}
