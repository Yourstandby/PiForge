/**
 * From Uiverse.io by Sourcesketch - https://uiverse.io/Sourcesketch/shy-walrus-51
 * MIT License, Copyright (c) Sourcesketch
 */
/**
 * 主 Agent 在跑时的花朵加载器。
 *
 * 形状、配色（#e96 圆点 / #485 四瓣 / 白色外发光）、5s ease-in-out 转 1080° 再回位，
 * 全部保持源样式的数值不变；改的只有三处：
 * - 类名从 .flower-loader 收进 .pf-flower（源的类名太通用），关键帧同步叫 pf-flower；
 * - 源里用 text-indent:-9999px 藏了一句英文 "Loading…"：节点的按钮本身已经把状态写进
 *   aria-label（collab.status.*），这里再念一遍是重复，直接 aria-hidden；
 * - 外面套一层与头像同宽的槽位：四瓣外扩 16px 比 40px 的头像框宽，槽位保持原占位，
 *   换掉头像时卡片网格不会抖一下。
 */
export function FlowerLoader({ size = 40 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="pf-flower-slot"
      style={{ width: `min(${Math.max(16, size)}px, 100%)`, height: size }}
    >
      <span className="pf-flower" />
    </span>
  );
}
