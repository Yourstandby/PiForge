/**
 * From Uiverse.io by Sourcesketch - https://uiverse.io/Sourcesketch/shy-walrus-51
 * MIT License, Copyright (c) Sourcesketch
 */
/**
 * 主 Agent 在跑时的花朵加载器（头像右下角的角标位）。
 *
 * 形状、配色（#e96 圆点 / #485 四瓣 / 白色外发光）与 5s ease-in-out 的关键帧
 * 全部照源样式，一帧不改。改的只有：
 * - 类名从 .flower-loader 收进 .pf-flower，关键帧同步叫 pf-flower；
 * - 源尺寸的视觉总宽是 ≈58px（16px 圆点 + 四瓣半径 12px、中心距 17px），当角标太大，
 *   所以整个图形按 size / 58 等比缩放（scale 写在 transform 里，旋转与花瓣同步缩），
 *   布局盒子仍只有 16px，绝对定位后不参与行高；
 * - 源里 text-indent:-9999px 藏的 "Loading…" 去掉：节点的按钮已经用 aria-label
 *   念过 collab.status.*，再念一遍是重复。
 */
import type { CSSProperties } from "react";

export function FlowerLoader({ size = 10 }: { size?: number }) {
  /** 58 = 源图形缩放 1 时的视觉总宽，改这里等于改“角标多大”。 */
  const scale = Number((size / 58).toFixed(3));
  return (
    <span
      aria-hidden="true"
      className="pf-flower-slot"
      style={{ width: size, height: size, "--pf-flower-scale": scale } as CSSProperties}
    >
      <span className="pf-flower" />
    </span>
  );
}
