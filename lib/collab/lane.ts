/**
 * 泳道模式的读法：黑板尾部的 mode: ref 就是当前模式。
 *
 * 放在 lib 是因为三处都要用同一份判据：Host 的 hydrateLane、面板的模式按钮、
 * 以及 Gate/指标。判据分叉一次，就会出现"按钮显示协作、工具集按 solo 裁"这种
 * 只有截图才能发现的错位。
 *
 * 默认 solo：没有模式记录的会话按单 Agent 处理 —— 裁错方向的代价（普通会话
 * 失去 edit/write）远大于没裁上。
 */
export const LANE_MODES = ["solo", "collab"] as const;
export type LaneMode = (typeof LANE_MODES)[number];

export function laneModeOf(entries: readonly { refs?: readonly string[] | undefined }[]): LaneMode {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const refs = entries[i]!.refs ?? [];
    if (refs.includes("mode:collab")) return "collab";
    if (refs.includes("mode:solo")) return "solo";
  }
  return "solo";
}
