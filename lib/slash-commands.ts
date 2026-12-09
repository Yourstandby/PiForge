export interface SlashSkill {
  name: string;
  description?: string;
  disableModelInvocation?: boolean;
  sourceInfo?: {
    source?: string;
    scope?: string;
  };
}

export type SlashCommandKind = "command" | "skill" | "insert";

export interface SlashCommandItem {
  id: string;
  label: string;
  insertText: string;
  description: string;
  kind: SlashCommandKind;
  scope?: string;
}

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  { id: "clear", label: "/clear", insertText: "/clear ", description: "清空当前对话视图（不删除会话文件）", kind: "command" },
  { id: "new", label: "/new", insertText: "/new ", description: "在当前项目新建会话", kind: "command" },
  { id: "compact", label: "/compact", insertText: "/compact ", description: "压缩当前上下文", kind: "command" },
  { id: "tools", label: "/tools", insertText: "/tools ", description: "选择工具预设", kind: "command" },
  { id: "skills", label: "/skills", insertText: "/skills ", description: "查看或调用可用 skills", kind: "command" },
  { id: "statusline", label: "/statusline", insertText: "/statusline", description: "切换底部状态栏（窗口 + 会话 + git）", kind: "command" },
  { id: "imagine", label: "/imagine", insertText: "/imagine ", description: "用生图模型生成图片（需在设置中配置生图模型）", kind: "insert" },
  // bg-task 扩展注册的命令（设置里关掉「后台任务」后它才不存在）。
  { id: "task", label: "/task", insertText: "/task ", description: "后台任务：/task run <cmd> | /task list | /task cancel <id>", kind: "insert" },
];

export function getSlashTriggerQuery(value: string, caretIndex: number): string | null {
  if (caretIndex < 1) return null;
  const beforeCaret = value.slice(0, caretIndex);
  if (!beforeCaret.startsWith("/")) return null;
  if (beforeCaret.includes("\n")) return null;
  const query = beforeCaret.slice(1);
  if (/\s/.test(query)) return null;
  return query;
}

export function buildSlashCommandItems(query: string, skills: SlashSkill[]): SlashCommandItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  const skillItems = skills
    .filter((skill) => !skill.disableModelInvocation && skill.name.trim())
    .map((skill): SlashCommandItem => ({
      id: `skill:${skill.name}`,
      label: `/${skill.name}`,
      insertText: `/${skill.name} `,
      description: skill.description?.trim() || "Skill",
      kind: "skill",
      scope: skill.sourceInfo?.scope ?? skill.sourceInfo?.source,
    }));

  return [...BUILTIN_SLASH_COMMANDS, ...skillItems].filter((item) => {
    if (!normalizedQuery) return true;
    return item.label.slice(1).toLowerCase().includes(normalizedQuery) ||
      item.description.toLowerCase().includes(normalizedQuery) ||
      item.kind.includes(normalizedQuery);
  });
}

/**
 * 把选中的命令插回正文：协作输入框与单 Agent 输入框共用这一条规则。
 *
 * 规则只有一句：光标前那段若正好是一条以 / 开头的命令，就整段替换；
 * 否则按光标位置插入。写成纯函数是因为「替换」这一步最容易漏 ——
 * 漏了就会得到 /co/compact 这种两条命令粘在一起的正文。
 */
export function applySlashInsert(text: string, caret: number, insertText: string): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, at);
  const after = text.slice(at);
  const replaced = /^\/[^\s]*/.test(before) ? before.replace(/^\/[^\s]*/, "") : before;
  return { text: replaced + insertText + after, caret: replaced.length + insertText.length };
}
