/**
 * 席位命名：固定席位在**所有对话里都用同一个名字**，区分信息不进名字。
 *
 * 为什么：席位是常驻角色（Director / Coder / UI / QA / Ops），名字天天变就等于没有名字；
 * 而多个对话同时开着时又要能认出「这个 Director 是哪个对话的」。所以：
 *   - 名字只由席位决定（seatLabel / SESSION_SEAT_NAME）；
 *   - 会话身份单独放 sessionLabel，只在需要区分的地方（面包屑、跨会话列表）
 *     以 `Director · <tag>` 的形式拼上去；
 *   - 单会话视图里不拼，避免每行都挂一串会话 id。
 */
import type { CollabAgent } from "./model.ts";

/** 主 Agent 的固定席位名。 */
export const SESSION_SEAT_NAME = "Director";

/** 会话标签：有标题用标题（截到 12 字），没有标题用 session id 前 4 位。 */
export function sessionTag(title?: string | null, sessionId?: string | null): string {
  const trimmed = title?.trim();
  if (trimmed) return trimmed.length <= 12 ? trimmed : trimmed.slice(0, 12) + "…";
  const id = sessionId?.trim() ?? "";
  return id ? id.slice(0, 4) : "";
}

/**
 * 给人看的名字：主 Agent 恒为 Director，席位卡用席位固定名，子 Agent 用自报名字
 * （uuid 由 shortName 截断，见 model.ts）。
 */
export function seatLabel(agent: Pick<CollabAgent, "name" | "seat">): string {
  if (agent.seat === "parent") return SESSION_SEAT_NAME;
  return agent.name?.trim() ?? "";
}

/**
 * 需要区分「哪个对话的席位」时才拼接：`Director · 协作页上传`。
 * scoped=false（默认，单会话视图）只返回固定名。
 */
export function displayName(
  agent: Pick<CollabAgent, "name" | "seat" | "sessionLabel" | "sessionId">,
  options: { scoped?: boolean } = {},
): string {
  const base = seatLabel(agent);
  if (!options.scoped) return base;
  const tag = sessionTag(agent.sessionLabel, agent.sessionId);
  return tag ? base + " · " + tag : base;
}
