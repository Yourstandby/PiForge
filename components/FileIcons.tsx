// 文件/文件夹图标：与 ThinkingIcon / ToolIcon 同一套笔画语言
// （16 格画布、currentColor、1.2 描边、圆头圆角、不填充）。
//
// 规则只有两条：
//   1. 所有"文档"共用同一个折角纸外形，只换里面的小记号 —— 扫一列时外形不跳，记号才负责区分；
//   2. 语言类文件用 3px 等宽小字（TS / PY / RS…），结构类文件用形状（# / {} / >_ / 齿轮…）。
//      语言之间的差异本来就只在名字里，硬画成不同形状只会让它们互相认不出来。

interface IconProps {
  size?: number;
}

const DIM = "var(--text-dim)";
const STROKE = 1.2;

/** 折角纸外形：所有文档图标共用，保证一列文件的外轮廓完全一致。 */
const PAGE = "M4 2.2h4.5l3.4 3.4v8.2H4Z";
const PAGE_FOLD = "M8.4 2.4v3.4h3.3";

function Frame({ size, children }: IconProps & { children?: React.ReactNode }) {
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
function LangIcon({ label, variant = false, size = 14 }: { label: string; variant?: boolean; size?: number }) {
  return (
    <Frame size={size}>
      {variant && <circle cx="10.2" cy="11" r="0.85" fill={DIM} stroke="none" />}
      <text
        x={variant ? 7.1 : 7.9}
        y="11.4"
        textAnchor="middle"
        fontSize="3.3"
        fontFamily="var(--font-mono), monospace"
        fontWeight="600"
        fill={DIM}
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
          {/* 张开：前板下垂，顶盖掀开 */}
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
function StyleIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size}>
      <path d="M6.6 8.6h4.2M6.2 10.9h4.2M8.9 7.7l-.7 4M10.6 7.7l-.7 4" />
    </Frame>
  );
}

/** 数据/配置对象：花括号 */
function BracesIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size}>
      <path d="M7 7.9c-.9 0-1 .5-1 1.1s-.1 1.1-1 1.1M9.2 7.9c.9 0 1 .5 1 1.1s.1 1.1 1 1.1" />
    </Frame>
  );
}

/** 散文：两行正文 */
function ProseIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size}>
      <path d="M6 9h4M6 11.2h3" />
    </Frame>
  );
}

/** 标记语言：一对尖括号 */
function TagIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size}>
      <path d="M7.2 8 6 9.9l1.2 1.9M9.2 8l1.2 1.9-1.2 1.9" />
    </Frame>
  );
}

/** Shell / 脚本：>_ 提示符（和工具行的终端图标同一形状，读起来是同一件事） */
function ShellIcon({ size = 14 }: IconProps) {
  return (
    <Frame size={size}>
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
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={DIM} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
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
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={DIM} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.4" y="7.2" width="9.2" height="6.2" rx="1.3" />
      <path d="M5.8 7.2V5.6a2.2 2.2 0 0 1 4.4 0v1.6" />
    </svg>
  );
}

/** 环境变量：两行键值 */
function EnvIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={DIM} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.6 5.4h4M8.6 5.4h2.4M2.6 10.6h2.4M6.6 10.6h6.8" />
      <circle cx="7.6" cy="5.4" r="0.9" fill={DIM} stroke="none" />
      <circle cx="5.5" cy="10.6" r="0.9" fill={DIM} stroke="none" />
    </svg>
  );
}

/** 配置：齿轮 */
function ConfigIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={DIM} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="2.3" />
      <path d="M8 2.4v1.7M8 11.9v1.7M13.6 8h-1.7M4.1 8H2.4M12 4l-1.2 1.2M5.2 10.8 4 12M12 12l-1.2-1.2M5.2 5.2 4 4" />
    </svg>
  );
}

/** 容器镜像：叠起来的层 */
function DockerfileIcon({ size = 14 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={DIM} strokeWidth={STROKE} strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.4 8.4h11.2v3.4H2.4zM4.6 8.4V5.9h2.6v2.5M9 8.4V5.9h2.6v2.5" />
    </svg>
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
    case "ts":      return <LangIcon label="TS" size={size} />;
    case "tsx":     return <LangIcon label="TS" variant size={size} />;
    case "js":      return <LangIcon label="JS" size={size} />;
    case "mjs":
    case "cjs":     return <LangIcon label="JS" size={size} />;
    case "jsx":     return <LangIcon label="JS" variant size={size} />;
    case "py":      return <LangIcon label="PY" size={size} />;
    case "rs":      return <LangIcon label="RS" size={size} />;
    case "go":      return <LangIcon label="GO" size={size} />;
    case "rb":      return <LangIcon label="RB" size={size} />;
    case "java":    return <LangIcon label="JV" size={size} />;
    case "kt":      return <LangIcon label="KT" size={size} />;
    case "swift":   return <LangIcon label="SW" size={size} />;
    case "c":
    case "h":       return <LangIcon label="C" size={size} />;
    case "cpp":
    case "hpp":     return <LangIcon label="C+" size={size} />;
    case "cs":      return <LangIcon label="C#" size={size} />;
    case "php":     return <LangIcon label="PH" size={size} />;
    case "sql":     return <LangIcon label="SQL" size={size} />;
    case "css":
    case "less":    return <StyleIcon size={size} />;
    case "scss":
    case "sass":    return <StyleIcon size={size} />;
    case "json":
    case "jsonl":
    case "yaml":
    case "yml":
    case "toml":
    case "ini":     return <BracesIcon size={size} />;
    case "md":
    case "mdx":
    case "txt":     return <ProseIcon size={size} />;
    case "html":
    case "htm":
    case "xml":
    case "svg":     return <TagIcon size={size} />;
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "ps1":     return <ShellIcon size={size} />;
    case "graphql":
    case "gql":     return <BracesIcon size={size} />;
    case "tf":
    case "hcl":     return <ConfigIcon size={size} />;
    default:        return <GenericFileIcon size={size} />;
  }
}
