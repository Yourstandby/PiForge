import {
  BookOpenIcon,
  BracesIcon,
  FilePenIcon,
  FileTextIcon,
  FolderTreeIcon,
  GitBranchIcon,
  GlobeIcon,
  ImageIcon,
  ListChecksIcon,
  SearchIcon,
  SparklesIcon,
  TerminalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";

/**
 * 工具名 → 图标。
 *
 * T3 的 `TimelineToolActivityIcon` 吃的是 contracts 里的 `toolIcon` 枚举（服务端给的），
 * PiForge 这边工具名是自由字符串，所以直接按名字归类。归不进去的一律扳手 ——
 * 宁可通用，也不要为一个不认识的名字瞎猜成「文件」。
 */
const ICONS: ReadonlyArray<readonly [readonly string[], LucideIcon]> = [
  [["bash", "shell", "sh", "zsh", "exec", "command", "terminal", "run"], TerminalIcon],
  [["read", "cat", "view", "open"], FileTextIcon],
  [["write", "create", "edit", "apply", "patch", "replace", "insert"], FilePenIcon],
  [["grep", "rg", "search", "find", "glob"], SearchIcon],
  [["ls", "list", "tree", "dir"], FolderTreeIcon],
  [["webfetch", "web", "fetch", "http", "browse"], GlobeIcon],
  [["websearch", "search_web"], SearchIcon],
  [["image", "screenshot", "ocr"], ImageIcon],
  [["task", "todo", "plan", "checklist"], ListChecksIcon],
  [["git", "branch", "worktree", "commit", "pr"], GitBranchIcon],
  [["codemode", "script", "js", "python", "node"], BracesIcon],
  [["skill", "agent", "subagent", "memory", "doc"], SparklesIcon],
  [["read_doc", "doc", "wiki", "notebook"], BookOpenIcon],
];

export function toolIcon(name: string | undefined): LucideIcon {
  if (!name) return WrenchIcon;
  const key = name.toLowerCase().replace(/[^a-z_]/gu, "");
  for (const [names, Icon] of ICONS) {
    if (names.some((candidate) => key === candidate || key.startsWith(candidate))) return Icon;
  }
  return WrenchIcon;
}
