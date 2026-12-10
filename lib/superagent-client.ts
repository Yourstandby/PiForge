/**
 * 驻场卡片的前端数据入口（只走自家 /api，不直连 Host）。
 *
 * 纪律：这里只做 transport。顺序、文案、上限仍在 Host 的 cardOf()；组件只画 props。
 */
import type { SuperagentCardResult } from "../contract/domains/superagent.ts";

const ENDPOINT = "/api/superagent";

/** 拉一次卡片快照；未启用时返回 { enabled: false }（不是错误，调用方别画红条）。 */
export async function fetchSuperagentCard(options: { mode?: "off" | "observe" | "auto"; paused?: boolean; signal?: AbortSignal } = {}): Promise<SuperagentCardResult> {
  const params = new URLSearchParams();
  if (options.mode) params.set("mode", options.mode);
  if (options.paused) params.set("paused", "1");
  const query = params.toString();
  const response = await fetch(query ? `${ENDPOINT}?${query}` : ENDPOINT, { signal: options.signal, cache: "no-store" });
  if (!response.ok) throw new Error(`GET ${ENDPOINT} → ${response.status}`);
  return (await response.json()) as SuperagentCardResult;
}

/** 暂停/恢复。Host 未启用时返回 { enabled: false }，调用方把它当"没这个功能"，不要重试。 */
export async function setSuperagentPaused(paused: boolean): Promise<{ enabled: false } | { enabled: true; paused: boolean }> {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paused }),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`POST ${ENDPOINT} → ${response.status}`);
  return (await response.json()) as { enabled: false } | { enabled: true; paused: boolean };
}
