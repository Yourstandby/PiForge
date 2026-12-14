"use client";

import type { CSSProperties } from "react";
import {
  PREVIEW_CIRCLE_BLUR,
  PREVIEW_CIRCLE_SCALE,
  previewCircleStyle,
  previewEdgeShadow,
  type PreviewMode,
  type ThemePreviewColors,
} from "@/lib/theme-preview";

/** 线框预览（搬 t3 的 ThemeWireframe）：一块迷你界面示意，卡片用它当缩略图。 */
function WireframePane({
  colors,
  clip,
}: {
  colors: ThemePreviewColors;
  clip?: "left" | "right";
}) {
  const line = "rgb(127 127 127 / 0.25)";
  const clipStyle: CSSProperties | undefined =
    clip === undefined
      ? undefined
      : {
          clipPath:
            clip === "left"
              ? "polygon(0 0, calc(50% - 1px) 0, calc(50% - 1px) 100%, 0 100%)"
              : "polygon(calc(50% + 1px) 0, 100% 0, 100% 100%, calc(50% + 1px) 100%)",
        };
  return (
    <span className="absolute inset-0" style={clipStyle}>
      <span className="absolute inset-0" style={{ backgroundColor: colors.canvas }} />
      <span
        className="absolute inset-y-0 left-0 w-[22%]"
        style={{ backgroundColor: colors.sidebar, boxShadow: `inset -1px 0 0 ${line}` }}
      />
      <span
        className="absolute left-[3%] top-[8%] h-[8%] w-[16%] rounded-md"
        style={{ backgroundColor: colors.surface, boxShadow: `inset 0 0 0 1px ${line}` }}
      />
      <span
        className="absolute left-[3%] top-[22%] h-[7%] w-[16%] rounded-md"
        style={{ backgroundColor: colors.accentSurface }}
      />
      <span
        className="absolute left-[3%] top-[32%] h-[7%] w-[16%] rounded-md"
        style={{ backgroundColor: colors.messageSurface, opacity: 0.7 }}
      />
      <span
        className="absolute left-[3%] top-[42%] h-[7%] w-[16%] rounded-md"
        style={{ backgroundColor: line, opacity: 0.7 }}
      />
      <span
        className="absolute bottom-[9%] right-[5%] h-[16%] w-[46%] rounded-lg"
        style={{ backgroundColor: colors.surface, boxShadow: `inset 0 0 0 1px ${line}` }}
      />
      <span
        className="absolute bottom-[12%] right-[25%] block aspect-square h-[10%] rounded-full"
        style={{ backgroundColor: colors.messageAction }}
      />
      <span
        className="absolute right-[5%] top-[8%] h-[46%] w-[20%] rounded-lg"
        style={{
          backgroundColor: colors.surface,
          boxShadow: `inset 0 0 0 1px ${line}, 0 2px 5px rgb(0 0 0 / 0.14)`,
        }}
      >
        {[0, 1, 2].map((row) => (
          <span
            className="absolute left-[11%] right-[11%] flex items-center gap-1"
            key={row}
            style={{ top: `${10 + row * 30}%`, height: "20%" }}
          >
            <span
              className="block aspect-square h-[26%] rounded-full"
              style={{
                backgroundColor:
                  row === 0 ? "#34d399" : row === 1 ? colors.messageAction : "#fbbf24",
                opacity: 0.55,
              }}
            />
            <span className="block h-[30%] w-[52%] rounded-sm" style={{ backgroundColor: line }} />
          </span>
        ))}
      </span>
    </span>
  );
}

export function ThemeWireframe({
  className,
  panes,
}: {
  className?: string;
  panes: ReadonlyArray<{ colors: ThemePreviewColors; clip?: "left" | "right" }>;
}) {
  return (
    <span
      aria-hidden
      className={`relative block w-full overflow-hidden rounded-lg border border-black/10 dark:border-white/10 ${className ?? ""}`}
    >
      {panes.map((pane) => (
        <WireframePane clip={pane.clip} colors={pane.colors} key={pane.clip ?? "pane"} />
      ))}
    </span>
  );
}

export function ThemePreviewCircle({
  colors,
  mode,
  className,
}: {
  colors: ThemePreviewColors;
  mode: PreviewMode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={`relative block size-14 shrink-0 overflow-hidden rounded-full border-2 border-[var(--bg)] ${className ?? ""}`}
      style={{ boxShadow: previewEdgeShadow(mode) }}
    >
      <span
        className="absolute inset-0 rounded-full"
        style={{
          ...previewCircleStyle(colors, mode),
          filter: `blur(${PREVIEW_CIRCLE_BLUR}px)`,
          transform: `scale(${PREVIEW_CIRCLE_SCALE})`,
        }}
      />
    </span>
  );
}
