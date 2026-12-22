export interface SlashSkill {
  name: string;
  description?: string;
  /**
   * 模型是否**不许自动调用**它。
   *
   * 这**不是**「技能被停用」：dmi=true 恰恰是「只能由人显式 /名字 触发」的技能
   * （外部装进来的技能默认就是这样）。上一版把它当成禁用过滤掉了，
   * 结果 / 菜单里几乎只剩内置命令 —— 人看到的正是「这个好像不能调 skill」。
   */
  disableModelInvocation?: boolean;
  /** 由 /api/skills 算出的健康度：dismissed = 人手动忽略的，只有它算「没激活」。 */
  health?: {
    state?: "active" | "dormant" | "suspect" | "stale";
    dismissed?: boolean;
    /** 准入失败的技能调不动，不该占候选位。 */
    admission?: { ok?: boolean; applicable?: boolean };
  };
  sourceInfo?: {
    source?: string;
    scope?: string;
  };
}

export type SlashCommandKind = "command" | "skill" | "insert";

/** 两个斜杠浮层共用的分类标题/角标 i18n key（见 lib/i18n/dictionaries.ts）。 */
export const SLASH_KIND_KEY = {
  command: "collab.slash.kindCommand",
  skill: "collab.slash.kindSkill",
  insert: "collab.slash.kindInsert",
} as const satisfies Record<SlashCommandKind, string>;

export interface SlashCommandItem {
  id: string;
  label: string;
  insertText: string;
  description: string;
  kind: SlashCommandKind;
  scope?: string;
  /** 只有人显式 /名字 才能用（模型不会自动调）：候选里要标出来。 */
  manualOnly?: boolean;
}

/**
 * 技能能不能出现在 / 候选里。
 *
 * 判据只有一条：**人没有把它忽略掉**（health.dismissed）。这是「我激活过的才看得见」
 * 的准确语义 —— 技能设置面板那个开关写的就是 dismissed。
 *
 * 明确不看 disableModelInvocation：它的语义是「只许人手动调」，正是最该出现在
 * 候选里的那一类。准入失败（admission.ok=false 且该标准适用）的也排除：
 * 那种技能点进去也跑不动，给候选等于给一个必然失败的动作。
 */
export function isAvailableSkill(skill: SlashSkill): boolean {
  if (!skill.name.trim()) return false;
  if (skill.health?.dismissed === true) return false;
  if (skill.health?.admission?.applicable === true && skill.health.admission.ok === false) return false;
  return true;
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
    .filter(isAvailableSkill)
    .map((skill): SlashCommandItem => ({
      id: `skill:${skill.name}`,
      label: `/${skill.name}`,
      insertText: `/${skill.name} `,
      description: skill.description?.trim() || "Skill",
      kind: "skill",
      scope: skill.sourceInfo?.scope ?? skill.sourceInfo?.source,
      /* 仅手动可用的技能标出来：人要知道它是「显式调用」还是「模型也会自己用」。 */
      ...(skill.disableModelInvocation ? { manualOnly: true } : {}),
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
