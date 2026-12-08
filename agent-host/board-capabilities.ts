/**
 * 把黑板上的 `grant` 记录解析成能力授权（CapabilityGrant）。
 *
 * ref 约定早在 lib/collab/model.ts 里定好了：`cap:<agentId>:<skill|mcp>:<id>`，
 * 同 key 以最后一条为准，带 `revoke` 的那条表示撤销。那条链路服务的是 UI；
 * 这里做同一件事，但给宿主用 —— 派活时要把授权真正带进子 Agent 的能力表。
 *
 * 为什么复用同一个格式而不是另发明一套：两处若各写一份，UI 上"已授予"和
 * 子 Agent 实际拿到的会悄悄分叉，而这种分叉在界面上完全看不出来。
 */
import type { BoardEntry } from "../contract/domains/board.ts";
import type { CapabilityGrant } from "./seat-capabilities.ts";

/** 解析结果：按 agent id 分组，以及"没指定是谁"的全局授权。 */
export interface BoardCapabilityGrants {
  /** agentId → 该 agent 的授权（已含撤销态）。 */
  byAgent: Map<string, CapabilityGrant[]>;
  /**
   * 给全体的授权（ref 里 agentId 为 `*`）。
   *
   * 主 Agent 常在派活前先播一条"这次可以用 github"，它不知道子 Agent 的 id
   * （id 是 spawn 时才生成的），所以必须支持这种写法，否则整体授权只能靠猜。
   */
  global: CapabilityGrant[];
}

export function parseBoardCapabilities(board: readonly BoardEntry[]): BoardCapabilityGrants {
  const byKey = new Map<string, CapabilityGrant>();
  for (const entry of board) {
    if (entry.kind !== "grant") continue;
    const refs = entry.refs ?? [];
    const revoked = refs.includes("revoke");
    for (const ref of refs) {
      /* 从右往左切：agentId 自己也含冒号（seat:coder / subagent-xxx 不含，但 seat:xxx 含）。
         老写法 split(":") 后取 parts[1]，会把 seat:coder 截成 "seat" —— UI 那条链路的
         解析也有同样的边界，这里按"最后两段是 kind:id、中间整段是 agentId"来取。 */
      if (!ref.startsWith("cap:")) continue;
      const rest = ref.slice(4);
      const lastColon = rest.lastIndexOf(":");
      if (lastColon < 0) continue;
      const id = rest.slice(lastColon + 1);
      const beforeId = rest.slice(0, lastColon);
      const kindColon = beforeId.lastIndexOf(":");
      if (kindColon < 0) continue;
      const kind = beforeId.slice(kindColon + 1);
      if (kind !== "skill" && kind !== "mcp") continue;
      const agentId = beforeId.slice(0, kindColon);
      if (!agentId || !id) continue;
      /* 同 key 后写覆盖前写：黑板是只追加日志，"最后一条"才是当前状态。 */
      byKey.set(agentId + "|" + kind + "|" + id, {
        kind,
        id,
        source: "board",
        active: !revoked,
      });
    }
  }
  const byAgent = new Map<string, CapabilityGrant[]>();
  const global: CapabilityGrant[] = [];
  for (const [key, grant] of byKey) {
    const agentId = key.slice(0, key.indexOf("|"));
    if (agentId === "*") {
      global.push(grant);
      continue;
    }
    const list = byAgent.get(agentId) ?? [];
    list.push(grant);
    byAgent.set(agentId, list);
  }
  return { byAgent, global };
}

/**
 * 取某个 agent 的实际授权：它自己的 + 全局的（自己优先，撤销能压过全局）。
 *
 * 判据是"来源更近的为准"：某人被单独撤掉了 github，不该因为有一条全局 github
 * 就又把它加回来 —— 否则撤销按钮的作用会被全局授权悄悄抹平。
 */
export function capabilitiesForAgent(
  grants: BoardCapabilityGrants,
  agentId: string,
): CapabilityGrant[] {
  const own = grants.byAgent.get(agentId) ?? [];
  const ownIds = new Set(own.map((row) => row.kind + "|" + row.id));
  return [...own, ...grants.global.filter((row) => !ownIds.has(row.kind + "|" + row.id))];
}
