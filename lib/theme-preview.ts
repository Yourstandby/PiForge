import type { CSSProperties } from "react";

/** 主题卡预览配色：照 t3 的 7 个角色，从主题包的 CSS 变量里取，缺的退回标准色。 */
export type PreviewMode = "light" | "dark";

export interface ThemePreviewColors {
  sidebar: string;
  canvas: string;
  surface: string;
  accentSurface: string;
  accent: string;
  messageSurface: string;
  messageAction: string;
}

const ROLE_VARS: Record<keyof ThemePreviewColors, readonly string[]> = {
  sidebar: ["--sidebar", "--bg-panel"],
  canvas: ["--bg"],
  surface: ["--bg-elevated", "--material-popover"],
  accentSurface: ["--accent-soft"],
  accent: ["--accent"],
  messageSurface: ["--message-surface"],
  messageAction: ["--message-action"],
};

export const STANDARD_PREVIEW_COLORS: Record<PreviewMode, ThemePreviewColors> = {
  light: {
    sidebar: "#f5f5f7",
    canvas: "#fcfcfa",
    surface: "#ffffff",
    accentSurface: "#dbeafe",
    accent: "#3b82f6",
    messageSurface: "#f2f3f6",
    messageAction: "#2563eb",
  },
  dark: {
    sidebar: "#1b1e24",
    canvas: "#14171c",
    surface: "#23272e",
    accentSurface: "#1e2a44",
    accent: "#3b82f6",
    messageSurface: "#1f232a",
    messageAction: "#60a5fa",
  },
};

export function previewColorsFor(
  vars: Record<string, string> | null | undefined,
  mode: PreviewMode,
): ThemePreviewColors {
  const out = { ...STANDARD_PREVIEW_COLORS[mode] };
  if (!vars) return out;
  for (const role of Object.keys(ROLE_VARS) as Array<keyof ThemePreviewColors>) {
    for (const name of ROLE_VARS[role]) {
      const value = vars[name];
      if (value) {
        out[role] = value;
        break;
      }
    }
  }
  return out;
}

/** t3 的球体渲染参数：径向提亮 + 两个色斑，数字原样搬过来。 */
const SPECS = {
  light: {
    baseTarget: "#ffffff",
    baseWeight: 0.8,
    accent: { center: [0.72, 0.22], middleOffset: 0.28, middleOpacity: 0.72, endOffset: 0.58 },
    action: { center: [0.18, 0.82], startOpacity: 0.45, endOffset: 0.55 },
    scale: 1.1,
    blur: 3,
  },
  dark: {
    baseTarget: "#09090b",
    baseWeight: 0.8,
    accent: { center: [0.28, 0.78], middleOffset: 0.28, middleOpacity: 0.62, endOffset: 0.58 },
    action: { center: [0.82, 0.18], startOpacity: 0.45, endOffset: 0.55 },
    scale: 1.1,
    blur: 3,
  },
} as const;

export const PREVIEW_CIRCLE_BLUR = SPECS.light.blur;
export const PREVIEW_CIRCLE_SCALE = SPECS.light.scale;

export function previewCircleStyle(colors: ThemePreviewColors, mode: PreviewMode): CSSProperties {
  const spec = SPECS[mode];
  const accentAt = `${spec.accent.center[0] * 100}% ${spec.accent.center[1] * 100}%`;
  const actionAt = `${spec.action.center[0] * 100}% ${spec.action.center[1] * 100}%`;
  return {
    backgroundColor: `color-mix(in oklab, ${colors.canvas} ${spec.baseWeight * 100}%, ${spec.baseTarget})`,
    backgroundImage: [
      `radial-gradient(circle at ${accentAt} in oklab, ${colors.accent} 0%, color-mix(in oklab, ${colors.accent} ${spec.accent.middleOpacity * 100}%, transparent) ${spec.accent.middleOffset * 100}%, transparent ${spec.accent.endOffset * 100}%)`,
      `radial-gradient(circle at ${actionAt} in oklab, color-mix(in oklab, ${colors.messageAction} ${spec.action.startOpacity * 100}%, transparent) 0%, transparent ${spec.action.endOffset * 100}%)`,
    ].join(", "),
  };
}

export function previewEdgeShadow(mode: PreviewMode): string {
  return mode === "dark"
    ? "inset 0 0 0 1px rgb(255 255 255 / 0.14), 0 1px 2px rgb(0 0 0 / 0.18)"
    : "inset 0 0 0 1px rgb(0 0 0 / 0.10), 0 1px 2px rgb(0 0 0 / 0.08)";
}
