/**
 * 主题包数据（搬自 t3code `packages/shared/src/themePalettes.ts`）。
 *
 * 只取我们需要的 16 个语义角色，映射到本项目的 CSS 变量：
 *   canvas→--bg · chrome→--bg-panel · surface→--bg-elevated · surfaceRaised→--material-popover
 *   sidebarRowHover→--bg-hover · sidebarRowSelected→--bg-selected · border→--border
 *   sidebarBorder→--divider · text→--text · textMuted→--text-muted · iconMuted→--text-dim
 *   accent→--accent · accentSurface→--accent-soft · accentForeground→--accent-contrast
 *   error→--danger · warning→--warning
 *
 * 没映射的角色（toolbar / terminal / message* / searchMatch* …）我们还没有对应变量；
 * 需要时先往 globals.css 的 :root 加变量，再在这里加映射，别在下游写死颜色。
 *
 * 生成口径：t3code 的 `BUILT_IN_THEMES` + `getThemeColorsForAppearance(theme, "dark")`。
 * 值是 oklch()，Electron/Chromium 原生支持；改色请回 t3code 侧改再重新生成。
 */

export type ThemeVars = Record<string, string>;

export interface ThemeStyle {
  label: string;
  light: ThemeVars;
  dark: ThemeVars;
}

/** 内置主题包。"default" 不在表里 —— 它就是 globals.css 的 :root，切回默认等于清掉覆盖。 */
export const THEME_STYLES = {
  "t3-chat": {
    label: "T3 Chat",
    light: {
      "--bg": "oklch(0.982446 0.010114 325.653)",
      "--bg-panel": "oklch(0.982446 0.010114 325.653)",
      "--bg-elevated": "oklch(0.971835 0.012884 321.894)",
      "--material-popover": "oklch(0.988235 0.005049 325.615)",
      "--bg-hover": "oklch(0.978851 0.001321 106.424)",
      "--bg-selected": "oklch(0.978851 0.001321 106.424)",
      "--border": "oklch(0.923531 0.021247 328.096)",
      "--divider": "oklch(0.938313 0.002552 48.717)",
      "--text": "oklch(0.325698 0.116116 325.037)",
      "--text-muted": "oklch(0.494754 0.190937 354.544)",
      "--text-dim": "oklch(0.494754 0.190937 354.544)",
      "--accent": "oklch(0.591646 0.217985 0.584)",
      "--accent-soft": "oklch(0.939552 0.024286 321.664)",
      "--accent-contrast": "oklch(1 0 0)",
      "--danger": "oklch(0.627117 0.248974 7.734)",
      "--warning": "oklch(0.76859 0.164659 70.08)",
    },
    dark: {
      "--bg": "oklch(0.22813 0.020366 307.469)",
      "--bg-panel": "oklch(0.22813 0.020366 307.469)",
      "--bg-elevated": "oklch(0.267101 0.02016 311.799)",
      "--material-popover": "oklch(0.279864 0.021572 309.532)",
      "--bg-hover": "oklch(0.23366 0.026081 338.196)",
      "--bg-selected": "oklch(0.23366 0.026081 338.196)",
      "--border": "oklch(0.266943 0.015262 302.425)",
      "--divider": "oklch(0.269132 0.030766 351.067)",
      "--text": "oklch(0.980735 0.004092 301.426)",
      "--text-muted": "oklch(0.880303 0.03077 342.696)",
      "--text-dim": "oklch(0.848252 0.038248 307.961)",
      "--accent": "oklch(0.460685 0.185347 4.099)",
      "--accent-soft": "oklch(0.364912 0.050794 308.491)",
      "--accent-contrast": "oklch(0.901233 0.057189 343.694)",
      "--danger": "oklch(0.458704 0.169677 3.815)",
      "--warning": "oklch(0.76859 0.164659 70.08)",
    },
  },
  "grove": {
    label: "Grove",
    light: {
      "--bg": "oklch(0.972369 0.005497 157.15)",
      "--bg-panel": "oklch(0.972369 0.005497 157.15)",
      "--bg-elevated": "oklch(0.972369 0.005497 157.15)",
      "--material-popover": "oklch(0.949276 0.004496 159.002)",
      "--bg-hover": "oklch(0.886676 0.027374 164.983)",
      "--bg-selected": "oklch(0.836654 0.040284 165.149)",
      "--border": "oklch(0.864831 0.01312 167.255)",
      "--divider": "oklch(0.860274 0.010287 168.339)",
      "--text": "oklch(0.222003 0.03479 328.979)",
      "--text-muted": "oklch(0.540472 0.014944 326.176)",
      "--text-dim": "oklch(0.540472 0.014944 326.176)",
      "--accent": "oklch(0.523295 0.112292 158.089)",
      "--accent-soft": "oklch(0.909438 0.021521 164.612)",
      "--accent-contrast": "oklch(0.990339 0.008411 325.64)",
      "--danger": "oklch(0.637823 0.237287 25.436)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
    dark: {
      "--bg": "oklch(0.260865 0.02152 162.75)",
      "--bg-panel": "oklch(0.260865 0.02152 162.75)",
      "--bg-elevated": "oklch(0.260865 0.02152 162.75)",
      "--material-popover": "oklch(0.363192 0.016572 165.32)",
      "--bg-hover": "oklch(0.374959 0.047124 159.686)",
      "--bg-selected": "oklch(0.437466 0.060406 158.958)",
      "--border": "oklch(0.457475 0.044046 160.971)",
      "--divider": "oklch(0.569253 0.015933 167.062)",
      "--text": "oklch(0.990339 0.008411 325.64)",
      "--text-muted": "oklch(0.666747 0.004239 187.292)",
      "--text-dim": "oklch(0.666747 0.004239 187.292)",
      "--accent": "oklch(0.796228 0.133058 157.319)",
      "--accent-soft": "oklch(0.437021 0.060312 158.962)",
      "--accent-contrast": "oklch(0.222003 0.03479 328.979)",
      "--danger": "oklch(0.655108 0.221148 23.473)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
  },
  "ocean": {
    label: "Ocean",
    light: {
      "--bg": "oklch(0.974199 0.002856 241.597)",
      "--bg-panel": "oklch(0.974199 0.002856 241.597)",
      "--bg-elevated": "oklch(0.974199 0.002856 241.597)",
      "--material-popover": "oklch(0.951058 0.002962 258.339)",
      "--bg-hover": "oklch(0.890798 0.024681 241.933)",
      "--bg-selected": "oklch(0.842113 0.037689 242.174)",
      "--border": "oklch(0.867646 0.013482 252.362)",
      "--divider": "oklch(0.862823 0.011384 256.926)",
      "--text": "oklch(0.222003 0.03479 328.979)",
      "--text-muted": "oklch(0.541555 0.017468 323.531)",
      "--text-dim": "oklch(0.541555 0.017468 323.531)",
      "--accent": "oklch(0.536684 0.120219 247.01)",
      "--accent-soft": "oklch(0.91295 0.018827 241.836)",
      "--accent-contrast": "oklch(0.990339 0.008411 325.64)",
      "--danger": "oklch(0.637823 0.237287 25.436)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
    dark: {
      "--bg": "oklch(0.242641 0.024125 250.573)",
      "--bg-panel": "oklch(0.242641 0.024125 250.573)",
      "--bg-elevated": "oklch(0.242641 0.024125 250.573)",
      "--material-popover": "oklch(0.348439 0.019942 253.696)",
      "--bg-hover": "oklch(0.353381 0.042285 245.043)",
      "--bg-selected": "oklch(0.413744 0.051943 243.848)",
      "--border": "oklch(0.438653 0.039496 245.44)",
      "--divider": "oklch(0.55859 0.019001 256.223)",
      "--text": "oklch(0.990339 0.008411 325.64)",
      "--text-muted": "oklch(0.652227 0.01149 273.31)",
      "--text-dim": "oklch(0.652227 0.01149 273.31)",
      "--accent": "oklch(0.758933 0.105833 241.548)",
      "--accent-soft": "oklch(0.413315 0.051874 243.855)",
      "--accent-contrast": "oklch(0.222003 0.03479 328.979)",
      "--danger": "oklch(0.655108 0.221148 23.473)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
  },
  "ember": {
    label: "Ember",
    light: {
      "--bg": "oklch(0.976527 0.002685 60.725)",
      "--bg-panel": "oklch(0.976527 0.002685 60.725)",
      "--bg-elevated": "oklch(0.976527 0.002685 60.725)",
      "--material-popover": "oklch(0.953321 0.002701 42.266)",
      "--bg-hover": "oklch(0.894819 0.024151 49.073)",
      "--bg-selected": "oklch(0.84723 0.037292 48.403)",
      "--border": "oklch(0.870631 0.013204 39.431)",
      "--divider": "oklch(0.865593 0.011154 35.246)",
      "--text": "oklch(0.222003 0.03479 328.979)",
      "--text-muted": "oklch(0.543023 0.017316 331.964)",
      "--text-dim": "oklch(0.543023 0.017316 331.964)",
      "--accent": "oklch(0.552831 0.129438 44.656)",
      "--accent-soft": "oklch(0.916502 0.01832 49.597)",
      "--accent-contrast": "oklch(0.990339 0.008411 325.64)",
      "--danger": "oklch(0.637823 0.237287 25.436)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
    dark: {
      "--bg": "oklch(0.245899 0.019144 42.044)",
      "--bg-panel": "oklch(0.245899 0.019144 42.044)",
      "--bg-elevated": "oklch(0.245899 0.019144 42.044)",
      "--material-popover": "oklch(0.351262 0.01565 37.592)",
      "--bg-hover": "oklch(0.356163 0.042933 49.385)",
      "--bg-selected": "oklch(0.416477 0.055442 50.489)",
      "--border": "oklch(0.44099 0.040202 48.807)",
      "--divider": "oklch(0.560372 0.016998 36.179)",
      "--text": "oklch(0.990339 0.008411 325.64)",
      "--text-muted": "oklch(0.654017 0.009505 13.287)",
      "--text-dim": "oklch(0.654017 0.009505 13.287)",
      "--accent": "oklch(0.762174 0.124117 52.082)",
      "--accent-soft": "oklch(0.416048 0.055354 50.484)",
      "--accent-contrast": "oklch(0.222003 0.03479 328.979)",
      "--danger": "oklch(0.655108 0.221148 23.473)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
  },
  "iris": {
    label: "Iris",
    light: {
      "--bg": "oklch(0.976531 0.003855 303.226)",
      "--bg-panel": "oklch(0.976531 0.003855 303.226)",
      "--bg-elevated": "oklch(0.976531 0.003855 303.226)",
      "--material-popover": "oklch(0.953326 0.004536 307.676)",
      "--bg-hover": "oklch(0.892522 0.030022 299.704)",
      "--bg-selected": "oklch(0.843236 0.045818 299.198)",
      "--border": "oklch(0.869608 0.018226 303.859)",
      "--divider": "oklch(0.864805 0.015938 305.371)",
      "--text": "oklch(0.222003 0.03479 328.979)",
      "--text-muted": "oklch(0.543042 0.018894 325.652)",
      "--text-dim": "oklch(0.543042 0.018894 325.652)",
      "--accent": "oklch(0.525348 0.15373 294.176)",
      "--accent-soft": "oklch(0.914882 0.022965 299.986)",
      "--accent-contrast": "oklch(0.990339 0.008411 325.64)",
      "--danger": "oklch(0.637823 0.237287 25.436)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
    dark: {
      "--bg": "oklch(0.225975 0.031062 293.741)",
      "--bg-panel": "oklch(0.225975 0.031062 293.741)",
      "--bg-elevated": "oklch(0.225975 0.031062 293.741)",
      "--material-popover": "oklch(0.335291 0.026008 296.394)",
      "--bg-hover": "oklch(0.320808 0.062152 294.23)",
      "--bg-selected": "oklch(0.372806 0.078525 294.203)",
      "--border": "oklch(0.40874 0.058536 295.893)",
      "--divider": "oklch(0.545895 0.027522 299.871)",
      "--text": "oklch(0.990339 0.008411 325.64)",
      "--text-muted": "oklch(0.640465 0.016197 304.171)",
      "--text-dim": "oklch(0.640465 0.016197 304.171)",
      "--accent": "oklch(0.671712 0.169136 293.929)",
      "--accent-soft": "oklch(0.372436 0.07841 294.204)",
      "--accent-contrast": "oklch(0.222003 0.03479 328.979)",
      "--danger": "oklch(0.655108 0.221148 23.473)",
      "--warning": "oklch(0.772406 0.172798 65.367)",
    },
  },
} as const satisfies Record<string, ThemeStyle>;

export type ThemeStyleId = "default" | keyof typeof THEME_STYLES;

export const THEME_STYLE_IDS: ReadonlyArray<Exclude<ThemeStyleId, "default">> = Object.keys(
  THEME_STYLES
) as Array<Exclude<ThemeStyleId, "default">>;

/** 某些主题包的 label 由 t3 定义，这里只做兜底，避免 UI 出现空标题。 */
export function themeStyleLabel(id: ThemeStyleId): string | null {
  return id === "default" ? null : (THEME_STYLES[id]?.label ?? id);
}
