"use client";

/**
 * 工具行的小图标：按工具名归一个"在干什么"的形状，代替原来那块「工具」文字 chip。
 *
 * 手写 SVG（和 ThinkingIcon 同一套笔画语言：16 格画布、currentColor、1.3 描边），
 * 不依赖图标包——格子对齐、粗细一致，和思考图标并排时看起来是一家人。
 * 认不出来的工具一律给扳手：宁可通用，也不要瞎猜成"文件"。
 */
const EXEC = ["bash", "shell", "sh", "zsh", "exec", "command", "terminal", "run", "codemode", "script", "node", "python", "npm", "pnpm"];
const READ = ["read", "cat", "view", "open", "doc"];
const EDIT = ["write", "create", "edit", "apply", "patch", "replace", "insert"];
const SEARCH = ["grep", "rg", "search", "find", "glob", "websearch"];
const LIST = ["ls", "list", "tree", "dir"];
const WEB = ["webfetch", "web", "fetch", "http", "browse", "url"];
const GIT = ["git", "branch", "worktree", "commit", "pr"];

type Kind = "exec" | "read" | "edit" | "search" | "list" | "web" | "git" | "generic";

function kindOf(name: string): Kind {
  const key = name.toLowerCase();
  const has = (list: string[]) => list.some((item) => key === item || key.startsWith(`${item}_`) || key.startsWith(`${item}-`));
  if (has(EXEC)) return "exec";
  if (has(EDIT)) return "edit";
  if (has(SEARCH)) return "search";
  if (has(READ)) return "read";
  if (has(LIST)) return "list";
  if (has(WEB)) return "web";
  if (has(GIT)) return "git";
  return "generic";
}

const SHAPES: Record<Kind, React.ReactNode> = {
  // 终端：>_ 提示符，最容易被读成"跑命令"
  exec: (
    <>
      <path d="M3.2 5.2 5.9 8l-2.7 2.8" />
      <path d="M8.4 11.4h4.4" />
    </>
  ),
  // 文件：带折角的纸
  read: (
    <>
      <path d="M4 2.6h4.6L12 5.9v7.5H4z" />
      <path d="M8.4 2.8v3.2h3.2" />
    </>
  ),
  // 编辑：斜置的铅笔
  edit: (
    <>
      <path d="M11.2 2.9 13 4.7l-7.3 7.3-2.4.6.6-2.4z" />
      <path d="M10.1 4 11.9 5.8" />
    </>
  ),
  // 搜索：放大镜
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <path d="M10.1 10.1 13.4 13.4" />
    </>
  ),
  // 列目录：两层嵌套的框
  list: (
    <>
      <path d="M2.8 4.4h4l1.2 1.6h5.2v6H2.8z" />
      <path d="M2.8 6h10.4" />
    </>
  ),
  // 联网：一根经线 + 赤道
  web: (
    <>
      <circle cx="8" cy="8" r="5.2" />
      <path d="M2.9 8h10.2" />
      <path d="M8 2.9c1.9 2 1.9 8.2 0 10.2M8 2.9c-1.9 2-1.9 8.2 0 10.2" />
    </>
  ),
  // git：一条主干 + 一个分叉点
  git: (
    <>
      <circle cx="5" cy="11.4" r="1.5" />
      <circle cx="5" cy="4.4" r="1.5" />
      <circle cx="11.4" cy="4.4" r="1.5" />
      <path d="M5 5.9v3.9M11.4 5.9c0 2.2-2.3 2.6-5 2.8" />
    </>
  ),
  // 通用：扳手
  generic: (
    <>
      <path d="M10.6 2.9a3 3 0 0 0-2.8 4.1L3 11.8l1.3 1.3 4.8-4.8a3 3 0 0 0 4.1-2.8l-1.8 1.8-1.5-1.5z" />
    </>
  ),
};

export function ToolIcon({
  name,
  size = 14,
  className,
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {SHAPES[kindOf(name)]}
    </svg>
  );
}
