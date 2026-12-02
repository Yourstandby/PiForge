export interface TitleBarOverlayTarget {
  setTitleBarOverlay?: (options: {
    color: string;
    symbolColor: string;
  }) => void;
}

export type TitleBarTheme = "light" | "dark" | "glacier";

interface OverlayColors {
  color: string;
  symbolColor: string;
}

/**
 * Height of the custom title bar. `components/TitleBar.tsx` draws a matching
 * 36px drag strip (`h-9`), so keep the two in sync.
 */
export const TITLE_BAR_OVERLAY_HEIGHT = 36;

/**
 * Window-control colors. Every entry mirrors the **opaque** surface the renderer
 * paints behind the native buttons (`components/TitleBar.tsx` uses
 * `bg-[#FCFCFA]`, which `app/globals.css` remaps to `--bg-elevated` = #1f232a
 * in dark mode), otherwise the overlay strip shows up as a lighter/darker slab
 * at the top-right corner. Glyphs use ink-soft for the same reason.
 */
const OVERLAY_COLORS: Record<TitleBarTheme, OverlayColors> = {
  light: { color: "#fcfcfa", symbolColor: "#374151" },
  dark: { color: "#1f232a", symbolColor: "#c2c8d2" },
  glacier: { color: "#1f232a", symbolColor: "#c2c8d2" },
};

export function normalizeTitleBarTheme(value: unknown): TitleBarTheme {
  return value === "glacier" || value === "dark" ? value : "light";
}

/** Window options for `new BrowserWindow({ titleBarOverlay })`. */
export function titleBarOverlayOptions(theme: TitleBarTheme = "light") {
  return { ...OVERLAY_COLORS[theme], height: TITLE_BAR_OVERLAY_HEIGHT };
}

/**
 * Updates window controls where the Electron runtime exposes title-bar overlays.
 * The API is unavailable on macOS and may be absent in some Electron builds.
 */
export function applyTitleBarOverlayTheme(
  target: TitleBarOverlayTarget | null,
  theme: unknown,
): boolean {
  if (typeof target?.setTitleBarOverlay !== "function") {
    return false;
  }

  target.setTitleBarOverlay(OVERLAY_COLORS[normalizeTitleBarTheme(theme)]);
  return true;
}
