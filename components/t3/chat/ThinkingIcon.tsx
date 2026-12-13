"use client";

/**
 * 思考（reasoning）条目的图标。
 *
 * T3 这边用的是 lucide 的 `BrainIcon`；这里按要求**手写一个 SVG**：
 * 一圈内切弧 + 中心点，读起来是"正在转的思考"，比两个肉球形状的小脑子更安静，
 * 也不依赖任何图标包（不会因为 lucide 升版改图形而变样）。
 * `currentColor` 描边，尺寸由外部 `size` 控制。
 */
export function ThinkingIcon({
  size = 16,
  className,
  active = false,
}: {
  size?: number;
  className?: string;
  /** 正在思考时让内圈慢慢转（转的是弧，不是整个图标，避免文字跟着晃）。 */
  active?: boolean;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {/* 外圈：断开的圆环，留一个缺口表示"还在往外想" */}
      <circle
        cx="8"
        cy="8"
        r="6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeDasharray="26 12"
        opacity="0.75"
      />
      {/* 内圈：两条短弧 + 圆心，转起来是"想"的动作 */}
      <g transform="translate(8 8)">
        <g className={active ? "animate-spin" : undefined} style={{ animationDuration: "2.4s" }}>
          <path
            d="M0 -3.2 A3.2 3.2 0 0 1 3.2 0"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <path
            d="M0 3.2 A3.2 3.2 0 0 1 -3.2 0"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </g>
        <circle cx="0" cy="0" r="0.9" fill="currentColor" />
      </g>
    </svg>
  );
}
