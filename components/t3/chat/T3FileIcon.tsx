"use client";

import { FileIcon, FolderIcon } from "lucide-react";

import { ensurePierreIconSprite, resolvePierreIconForEntry } from "@/lib/t3/pierre-icons";

/**
 * 文件图标：**原样用 T3 的图标集**（`@pierre/trees` 的内置 sprite + T3 自己补的几个），
 * 不是「按后缀挑个 lucide 图形染个色」的近似版。
 *
 * 颜色按**明暗两套**给（`light-dark(浅, 深)`），所以它和文字一起变：
 * 切夜晚模式时图标跟着深色那一档走，而不是留在浅色亮度上刺眼。
 * 这也是 T3 的做法（它的 `PierreEntryIcon` 按 theme 从 [light, dark] 里取一个）。
 */
const ICON_COLORS: Record<string, readonly [light: string, dark: string]> = {
  astro: ["#a631be", "#d568ea"],
  babel: ["#d5a910", "#ffd452"],
  bash: ["#199f43", "#5ecc71"],
  biome: ["#1a85d4", "#69b1ff"],
  bootstrap: ["#693acf", "#9d6afb"],
  browserslist: ["#d5a910", "#ffd452"],
  bun: ["#594c5b", "#79697b"],
  c: ["#1a85d4", "#69b1ff"],
  claude: ["#d47628", "#ffa359"],
  cpp: ["#1a85d4", "#69b1ff"],
  css: ["#693acf", "#9d6afb"],
  database: ["#a631be", "#d568ea"],
  default: ["#84848a", "#adadb1"],
  docker: ["#1a85d4", "#69b1ff"],
  eslint: ["#693acf", "#9d6afb"],
  git: ["#ff8c5b", "#d5512f"],
  go: ["#1ca1c7", "#68cdf2"],
  graphql: ["#d32a61", "#ff678d"],
  html: ["#d47628", "#ffa359"],
  image: ["#d32a61", "#ff678d"],
  javascript: ["#d5a910", "#ffd452"],
  json: ["#d47628", "#ffa359"],
  markdown: ["#199f43", "#5ecc71"],
  mcp: ["#17a5af", "#64d1db"],
  nextjs: ["#84848a", "#adadb1"],
  npm: ["#d52c36", "#ff6762"],
  oxc: ["#1ca1c7", "#68cdf2"],
  postcss: ["#d52c36", "#ff6762"],
  prettier: ["#17a5af", "#64d1db"],
  python: ["#1a85d4", "#69b1ff"],
  react: ["#1ca1c7", "#68cdf2"],
  ruby: ["#d52c36", "#ff6762"],
  rust: ["#d47628", "#ffa359"],
  sass: ["#d32a61", "#ff678d"],
  stylelint: ["#84848a", "#adadb1"],
  svelte: ["#d52c36", "#ff6762"],
  svg: ["#d47628", "#ffa359"],
  svgo: ["#199f43", "#5ecc71"],
  swift: ["#d47628", "#ffa359"],
  table: ["#17a5af", "#64d1db"],
  tailwind: ["#1ca1c7", "#68cdf2"],
  terraform: ["#693acf", "#9d6afb"],
  text: ["#84848a", "#adadb1"],
  typescript: ["#1a85d4", "#69b1ff"],
  vite: ["#a631be", "#d568ea"],
  vscode: ["#1a85d4", "#69b1ff"],
  vue: ["#199f43", "#5ecc71"],
  wasm: ["#693acf", "#9d6afb"],
  webpack: ["#1a85d4", "#69b1ff"],
  yml: ["#d52c36", "#ff6762"],
  zig: ["#d47628", "#ffa359"],
  zip: ["#d47628", "#ffa359"],
};

/**
 * 图标的颜色（`light-dark(浅, 深)`）。导出给 chip 用：
 * T3 里文件引用的**文字、图标、底色**是同一档颜色，只给图标上色会让 chip 花掉。
 * 返回 null 表示没有对应语言色（未知后缀），调用方应回落到前景色。
 */
export function fileIconColor(name: string, kind: "file" | "directory" = "file"): string | null {
  const icon = resolvePierreIconForEntry(name, kind);
  const [light, dark] = ICON_COLORS[icon?.token ?? "default"] ?? ICON_COLORS.default!;
  return `light-dark(${light}, ${dark})`;
}

/** 图标靠 `<use>` 引用文档里的 sprite；模块加载时就放进去，首次渲染即可见。 */
if (typeof document !== "undefined") ensurePierreIconSprite();

export function T3FileIcon({
  name,
  size = 12,
  kind = "file",
}: {
  name: string;
  size?: number;
  kind?: "file" | "directory";
}) {
  const icon = resolvePierreIconForEntry(name, kind);
  if (!icon) {
    return kind === "directory" ? (
      <FolderIcon size={size} className="text-icon-muted" aria-hidden="true" />
    ) : (
      <FileIcon size={size} className="text-icon-muted" aria-hidden="true" />
    );
  }
  const color = fileIconColor(name, kind);
  return (
    <svg
      aria-hidden="true"
      data-pierre-icon={icon.name}
      data-icon-token={icon.token}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="shrink-0"
      // light-dark() 跟着 <html> 的 color-scheme 走（PiForge 由 ThemeBoot 维护），
      // 所以图标和文字同步换色，不需要把 theme 从上面一层层传下来。
      style={{ color: color ?? "currentColor" }}
    >
      <use href={`#${icon.name}`} />
    </svg>
  );
}
