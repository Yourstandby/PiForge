/**
 * 撤回（retract）的目标计算。
 *
 * 会话文件本身就是一棵树：每条 entry 有 `id` + `parentId`，会话管理器只持有
 * 一个可移动的 leaf。所以「撤回这条消息以及它之后的一切」不需要删任何数据 ——
 * 把 leaf 移回**被撤消息的父节点**，后面的内容立刻离屏，但仍在文件里，
 * 随时可以原样移回来（= 撤销）。
 *
 * 这里只做纯计算，不发请求：谁来移 leaf 是 ChatSurface 的事。
 */
import type { SessionBranchNode } from "@contract/domains/sessions";

export interface RetractPlan {
  /** leaf 要移到的位置：被撤消息的父节点（null = 回到会话开头）。 */
  leafId: string | null;
  /**
   * 撤销的落点：被撤消息这条分支的最深叶子。
   * 原样移回去就等于「刚才什么都没发生」（撤回前的 leaf 也是它）。
   */
  restoreLeafId: string;
  /** 跟着一起离屏的条目数（含被撤的那条）：含 assistant / 工具结果的原始记录数。 */
  removed: number;
  /** 子树里的用户消息数 = 撤掉了几个「轮次」。一轮会展开成很多条记录（16 步工具循环 = 32 条）。 */
  turns: number;
}

/**
 * 算出一条撤回计划。条目不存在（本地乐观气泡还没进会话）时返回 null ——
 * 这种情况下没有可移动的锚点，调用方应该直接放弃。
 */
export function planRetract(
  nodes: readonly SessionBranchNode[],
  entryId: string,
): RetractPlan | null {
  if (!entryId) return null;
  const target = nodes.find((node) => node.id === entryId);
  if (!target) return null;

  const childrenOf = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const siblings = childrenOf.get(node.parentId);
    if (siblings) siblings.push(node.id);
    else childrenOf.set(node.parentId, [node.id]);
  }

  // 后代会一起离屏：工具结果通常挂在 assistant 消息下面，漏数就会少报。
  let removed = 0;
  let turns = 0;
  const stack = [target.id];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    removed += 1;
    const node = nodes.find((n) => n.id === id);
    if (node?.kind === "user") turns += 1;
    const children = childrenOf.get(id);
    if (children) stack.push(...children);
  }

  return {
    leafId: target.parentId ?? null,
    restoreLeafId: target.leafId || target.id,
    removed,
    turns: Math.max(1, turns),
  };
}

/**
 * 某个 leaf 往上的一串祖先 id（自己排第一），用来做快照的兜底匹配：
 * 客户端记的快照 leafId 可能和会话树上的 parentId 差一层（中间插了 system entry）。
 * 遇到环 / 悬空 parentId 就停，不死循环。
 */
export function leafChain(
  nodes: readonly SessionBranchNode[],
  leafId: string | null,
): string[] {
  if (!leafId) return [];
  const parentOf = new Map(nodes.map((node) => [node.id, node.parentId] as const));
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | null = leafId;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = parentOf.get(current) ?? null;
  }
  return chain;
}

/**
 * 撤回后 leaf 是否真的离屏了（= 至少移走了一条）。
 * 宿主切 leaf 对「已经是当前 leaf 的消息」是空操作，得靠这个判断要不要提示。
 */
export function retractMovedLeaf(plan: RetractPlan, currentLeafId: string | null): boolean {
  return currentLeafId !== plan.leafId;
}
