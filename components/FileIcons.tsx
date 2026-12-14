// 文件/文件夹图标：与 ThinkingIcon / ToolIcon 同一套笔画语言
// （16 格画布、1.2 描边、圆头圆角、不填充），颜色学 t3 按类型分档。
//
// 规则只有两条：
//   1. 所有"文档"共用同一个折角纸外形，只换里面的小记号 —— 扫一列时外形不跳，记号才负责区分；
//   2. 语言类文件用 3px 等宽小字（TS / PY / RS…），结构类文件用形状（# / {} / >_ / 齿轮…）。
//      语言之间的差异本来就只在名字里，硬画成不同形状只会让它们互相认不出来。
//
// 颜色：明暗两档写成 light-dark(浅, 深)，跟着 <html> 的 color-scheme 走（ThemeBoot 维护），
// 所以切夜晚模式时图标和文字一起换色，不用把 theme 一层层传下来。色值取自 t3 的
// ICON_COLORS（同一档色相，暗色那档提高亮度，避免深底上发黑）。

interface IconProps {
  size?: number;
}

/** 中性色：文件夹、兜底文件。 */
const DIM = "var(--text-dim)";
const STROKE = 1.2;

/** t3 的文件类型色板：token → [浅色, 深色]。 */
const FILE_COLORS: Record<string, readonly [light: string, dark: string]> = {
  typescript: ["#1a85d4", "#69b1ff"],
  javascript: ["#d5a910", "#ffd452"],
  python: ["#1a85d4", "#69b1ff"],
  go: ["#1ca1c7", "#68cdf2"],
  rust: ["#d47628", "#ffa359"],
  ruby: ["#d52c36", "#ff6762"],
  swift: ["#d47628", "#ffa359"],
  c: ["#1a85d4", "#69b1ff"],
  cpp: ["#1a85d4", "#69b1ff"],
  css: ["#693acf", "#9d6afb"],
  sass: ["#d32a61", "#ff678d"],
  html: ["#d47628", "#ffa359"],
  svg: ["#d47628", "#ffa359"],
  json: ["#d47628", "#ffa359"],
  yml: ["#d52c36", "#ff6762"],
  markdown: ["#199f43", "#5ecc71"],
  bash: ["#199f43", "#5ecc71"],
  graphql: ["#d32a61", "#ff678d"],
  database: ["#a631be", "#d568ea"],
  terraform: ["#693acf", "#9d6afb"],
  eslint: ["#693acf", "#9d6afb"],
  docker: ["#1a85d4", "#69b1ff"],
  git: ["#ff8c5b", "#d5512f"],
  text: ["#84848a", "#adadb1"],
  default: ["#84848a", "#adadb1"],
};

/** token → 可直接放进 CSS 的颜色。未知类型回落到中性灰。 */
function tint(token: string | undefined): string {
  const [light, dark] = FILE_COLORS[token ?? "default"] ?? FILE_COLORS.default!;
  return `light-dark(${light}, ${dark})`;
}

/** 折角纸外形：所有文档图标共用，保证一列文件的外轮廓完全一致。 */
const PAGE = "M4 2.2h4.5l3.4 3.4v8.2H4Z";
const PAGE_FOLD = "M8.4 2.4v3.4h3.3";

function Frame({ size, color = DIM, children }: IconProps & { color?: string; children?: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color }}
    >
      <path d={PAGE} />
      <path d={PAGE_FOLD} />
      {children}
    </svg>
  );
}

/**
 * 语言类：纸形 + 3px 等宽小字。字号与基线固定，换成 PY / RS 也不会错位。
 * 带 JSX/TSX 变体的语言不写第三个字母（14px 下必糊），改在右下角点一个小实点。
 */
function LangIcon({
  label,
  token,
  variant = false,
  size = 14,
}: {
  label: string;
  token: string;
  variant?: boolean;
  size?: number;
}) {
  return (
    <Frame size={size} color={tint(token)}>
      {variant && <circle cx="10.2" cy="11" r="0.85" fill="currentColor" stroke="none" />}
      <text
        x={variant ? 7.1 : 7.9}
        y="11.4"
        textAnchor="middle"
        fontSize="3.3"
        fontFamily="var(--font-mono), monospace"
        fontWeight="600"
        fill="currentColor"
        stroke="none"
        letterSpacing="0"
      >
        {label}
      </text>
    </Frame>
  );
}

// ── 文件夹 ────────────────────────────────────────────────────────────────

export function FolderIcon({ size = 14, open = false }: IconProps & { open?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke={DIM}
      strokeWidth={STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {open ? (
        <>
          <path d="M2 12.6V4.4h3.9l1.3 1.6h5.2v1.6" />
          <path d="M2 12.6 4.3 7.6h10L12 12.6Z" />
        </>
      ) : (
        <path d="M2 12.6V4.4h3.9l1.3 1.6h6.8v6.6Z" />
      )}
    </svg>
  );
}

// ── 结构类记号（纸形内的小形状） ──────────────────────────────────────────

/** 样式表：# 号 */
function StyleIcon({ size = 14, token = "css" }: IconProps & { token?: string }) {
  return (
    <Frame size={size} color={tint(token)}>
      <path d="M6.6 8.6h4.2M6.2 10.9h4.2M8.9 7.7l-.7 4M10.6 7.7l-.7 4" />
    </Frame>
  );
}

/** 数据/配置对象：花括号 */
function BracesIcon({ size = 14, token = "json" }: IconProps & { token?: string }) {
  return (
    <Frame size={size} color={tint(token)}>
      <path d="M7 7.9c-.9 0-1 .5-1 1.1s-.1 1.1-1 1.1M9.2 7.9c.9 0 1 .5 1 1.1s.1 1.1 1 1.1" />
    </Frame>
  );
}

/** 散文：两行正文 */
function ProseIcon({ size = 14, token = "markdown" }: IconProps & { token?: string }) {
  return (
    <Frame size={size} color={tint(token)}>
      <path d="M6 9h4M6 11.2h3" />
    </Frame>
  );
}

/** 标记语言：一对尖括号 */
function TagIcon({ size = 14, token = "html" }: IconProps & { token?: string }) {
  return (
    <Frame size={size} color={tint(token)}>
      <path d="M7.2 8 6 9.9l1.2 1.9M9.2 8l1.2 1.9-1.2 1.9" />
    </Frame>
  );
}

/** Shell / 脚本：>_ 提示符（和工具行的终端图标同一形状，读起来是同一件事） */
function ShellIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size} color={tint("bash")}>
      <path d="M6 8.4 7.6 10 6 11.6M8.8 11.6h1.9" />
    </Frame>
  );
}

/** 纯文本：无记号 */
function GenericFileIcon({ size = 14 }: IconProps) {
  return <Frame size={size} />;
}

// ── 独立形状（不是文档，就不套纸形） ──────────────────────────────────────

/** git 元信息：分支节点 */
function GitIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round" style={{ color: tint("git") }}>
      <circle cx="5.2" cy="3.9" r="1.4" />
      <circle cx="5.2" cy="11.7" r="1.4" />
      <circle cx="11" cy="3.9" r="1.4" />
      <path d="M5.2 5.4v4.9M11 5.4c0 2.2-2.2 2.6-4.6 2.9" />
    </svg>
  );
}

/** 依赖锁：挂锁 */
function LockFileIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round" style={{ color: tint("default") }}>
      <rect x="3.4" y="7.2" width="9.2" height="6.2" rx="1.3" />
      <path d="M5.8 7.2V5.6a2.2 2.2 0 0 1 4.4 0v1.6" />
    </svg>
  );
}

/** 环境变量：两行键值 */
function EnvIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round" style={{ color: tint("text") }}>
      <path d="M2.6 5.4h4M8.6 5.4h2.4M2.6 10.6h2.4M6.6 10.6h6.8" />
      <circle cx="7.6" cy="5.4" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="10.6" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 配置：齿轮 */
function ConfigIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round" style={{ color: tint("eslint") }}>
      <circle cx="8" cy="8" r="2.3" />
      <path d="M8 2.4v1.7M8 11.9v1.7M13.6 8h-1.7M4.1 8H2.4M12 4l-1.2 1.2M5.2 10.8 4 12M12 12l-1.2-1.2M5.2 5.2 4 4" />
    </svg>
  );
}

/** 容器镜像：叠起来的层 */
function DockerfileIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round" style={{ color: tint("docker") }}>
      <path d="M2.4 8.4h11.2v3.4H2.4zM4.6 8.4V5.9h2.6v2.5M9 8.4V5.9h2.6v2.5" />
    </svg>
  );
}

/** 基础设施即代码：两层盒子 —— 3 个子块叠成的资源图 */
function TerraformIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size} color={tint("terraform")}>
      <path d="M6.2 8.4h3M6.2 8.4v3.2M9.2 8.4v3.2M4.6 8.4 6.2 7.3M10.9 8.4 9.2 7.3" />
    </Frame>
  );
}

// ── 解析 ─────────────────────────────────────────────────────────────────

export function getFileIcon(name: string, size = 14): React.ReactNode {
  const lower = name.toLowerCase();
  const ext = lower.split(".").pop() ?? "";

  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return <DockerfileIcon size={size} />;
  if (lower === ".env" || lower.startsWith(".env.")) return <EnvIcon size={size} />;
  if (lower === ".gitignore" || lower === ".gitattributes" || lower === ".gitmodules") return <GitIcon size={size} />;
  if (lower.endsWith(".lock") || /^(package-lock\.json|yarn\.lock|bun\.lock|pnpm-lock\.yaml|cargo\.lock)$/.test(lower)) return <LockFileIcon size={size} />;
  if (/\.config\.(ts|js|mjs|cjs)$/.test(lower) || lower.startsWith(".eslintrc") || /^eslint\.config\.(mjs|js)$/.test(lower)) return <ConfigIcon size={size} />;

  switch (ext) {
    case "ts":      return <LangIcon label="TS" token="typescript" size={size} />;
    case "tsx":     return <LangIcon label="TS" token="typescript" variant size={size} />;
    case "js":
    case "mjs":
    case "cjs":     return <LangIcon label="JS" token="javascript" size={size} />;
    case "jsx":     return <LangIcon label="JS" token="javascript" variant size={size} />;
    case "py":      return <LangIcon label="PY" token="python" size={size} />;
    case "rs":      return <LangIcon label="RS" token="rust" size={size} />;
    case "go":      return <LangIcon label="GO" token="go" size={size} />;
    case "rb":      return <LangIcon label="RB" token="ruby" size={size} />;
    case "swift":   return <LangIcon label="SW" token="swift" size={size} />;
    case "java":    return <LangIcon label="JV" token="cpp" size={size} />;
    case "kt":      return <LangIcon label="KT" token="cpp" size={size} />;
    case "c":
    case "h":       return <LangIcon label="C" token="c" size={size} />;
    case "cpp":
    case "hpp":     return <LangIcon label="C+" token="cpp" size={size} />;
    case "cs":      return <LangIcon label="C#" token="cpp" size={size} />;
    case "php":     return <LangIcon label="PH" token="default" size={size} />;
    case "sql":     return <LangIcon label="SQL" token="database" size={size} />;
    case "css":
    case "less":    return <StyleIcon size={size} />;
    case "scss":
    case "sass":    return <StyleIcon size={size} token="sass" />;
    case "json":
    case "jsonl":
    case "toml":
    case "ini":     return <BracesIcon size={size} token="json" />;
    case "yaml":
    case "yml":     return <BracesIcon size={size} token="yml" />;
    case "md":
    case "mdx":     return <ProseIcon size={size} />;
    case "txt":     return <ProseIcon size={size} token="text" />;
    case "html":
    case "htm":
    case "xml":     return <TagIcon size={size} />;
    case "svg":     return <TagIcon size={size} token="svg" />;
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "ps1":     return <ShellIcon size={size} />;
    case "graphql":
    case "gql":     return <BracesIcon size={size} token="graphql" />;
    case "tf":
    case "hcl":     return <TerraformIcon size={size} />;
    default:        return <GenericFileIcon size={size} />;
  }
}
