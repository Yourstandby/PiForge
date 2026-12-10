/**
 * 席位能力继承：谁带着什么技能/MCP 上场，以及他招募的人继承什么。
 *
 * 为什么需要这一层：`TeamSeat` 早就写了每个席位的 `skills` / `mcp`，但没人读它们
 * —— 席位的卡片上印着 "S2 M1"，实际派出去的子 Agent 一个都没有。工具那边有
 * `resolveChildTools`（继承 + 越权拒绝），技能/MCP 这条链路则完全是空的。
 *
 * 三条规则（对应产品决定）：
 *   1. 全局配置稳定，不因某个 agent 而变 —— 这里只算"对这个人该开哪些"，不改全局；
 *   2. 席位预设能力由该席位的子 Agent 继承（招募来的同类也该具备同样的本事）；
 *   3. 运行期按需追加的（黑板 grant）优先级高于预设，且可被撤销。
 *
 * 这一层是**纯函数**：输入席位名 + 父能力 + 已授予记录，输出这个 agent 的能力表。
 * 真正的加载（spawn 子进程、读 MCP 配置）在调用方，这里不碰 IO。
 */
import type { CapabilityContract } from "./capability-contract.ts";
import { findSeat, type TeamSeat } from "../lib/collab/team.ts";

/** 一条能力授权：来自哪里、是否还生效。 */
export interface CapabilityGrant {
  kind: "skill" | "mcp";
  id: string;
  /** 授予方：seat（席位预设）/ board（黑板 grant 记录）/ inherited（父级继承）。 */
  source: "seat" | "board" | "inherited";
  /** false = 被撤销或被 gate 挡住，加载时跳过。 */
  active: boolean;
}

export interface ResolveCapabilitiesInput {
  /** 这个 agent 的名字（用来查它是不是某个席位）。 */
  name: string;
  /** 父 agent 的能力（主 Agent 的能力表）。递归时就是上一层的结果。 */
  parent?: readonly CapabilityGrant[];
  /** 黑板上的 grant 记录（已解析成结构），key 是 agent 名或 id。 */
  granted?: readonly CapabilityGrant[];
  /**
   * 已解析的席位（含项目级工卡覆盖，见 agent-host/seat-registry.ts）。
   *
   * 给了就用它，不再查 TEAM_SEATS 常量：派活链路必须传，否则人改过工卡之后，
   * 面板/正文是新配置、实际授权还是旧默认值 —— 配置只生效一半比不生效更难查。
   */
  seat?: TeamSeat;
}

export interface ResolvedCapabilities {
  skills: string[];
  mcp: string[];
  /** 逐条溯源：出了问题要能回答"这个 agent凭什么能碰 GitHub"。 */
  grants: CapabilityGrant[];
}

const EMPTY: ResolvedCapabilities = { skills: [], mcp: [], grants: [] };

function pushAll(target: CapabilityGrant[], items: readonly string[], kind: "skill" | "mcp", source: CapabilityGrant["source"]): void {
  for (const id of items) {
    if (!id) continue;
    if (target.some((row) => row.kind === kind && row.id === id && row.active)) continue;
    target.push({ kind, id, source, active: true });
  }
}

/**
 * 算出这个 agent 真正该拿到什么。
 *
 * 顺序即优先级（后者覆盖前者的 active 状态）：
 *   席位预设 → 父级继承 → 运行期授予（board）
 *
 * 为什么父级继承要排在席位预设之后：席位是"这个位置该有的"，父级是"这一批活
 * 额外需要的"。同一个 id 出现两次时以来源更近的为准（board > inherited > seat），
 * 这样主 Agent 临时收走的权限不会被席位预设又加回来。
 */
export function resolveCapabilities(input: ResolveCapabilitiesInput): ResolvedCapabilities {
  if (!input.name?.trim()) return EMPTY;

  const seat: TeamSeat | undefined = input.seat ?? findSeat(input.name);
  const grants: CapabilityGrant[] = [];

  if (seat) {
    pushAll(grants, seat.skills, "skill", "seat");
    pushAll(grants, seat.mcp, "mcp", "seat");
  }

  /* 父级能力：只有这一位是"席位自己招募的"才继承。
     非席位的一次性调研 agent 不带席位本事 —— 它做的事往往比席位窄，
     多给权限只会放大误用面。 */
  if (seat && input.parent) {
    for (const row of input.parent) {
      if (!row.active) continue;
      pushAll(grants, [row.id], row.kind, "inherited");
    }
  }

  /* 运行期授予最后应用：它能覆盖前面的同名项（含撤销）。 */
  if (input.granted) {
    for (const row of input.granted) {
      const existing = grants.find((item) => item.kind === row.kind && item.id === row.id);
      if (existing) existing.active = row.active;
      else grants.push({ ...row, source: "board" });
    }
  }

  return {
    skills: grants.filter((row) => row.kind === "skill" && row.active).map((row) => row.id),
    mcp: grants.filter((row) => row.kind === "mcp" && row.active).map((row) => row.id),
    grants,
  };
}

/** 合并进能力契约（capability-contract 的 needs 形状），供缺口检测使用。 */
export function capabilitiesToContract(
  resolved: ResolvedCapabilities,
  base: CapabilityContract,
): CapabilityContract {
  return {
    tools: base.tools,
    mcp: [...new Set([...base.mcp, ...resolved.mcp])],
    skills: [...new Set([...base.skills, ...resolved.skills])],
  };
}
