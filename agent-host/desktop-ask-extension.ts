/**
 * Inline pi extension: ask_user —— 让 agent 用「可点击的选项」问人。
 *
 * 为什么要有它：在正文里写「A 还是 B？」人得手动把答案打回输入框，措辞还常常对不上。
 * 这里把问题转成 ctx.ui.select（extension-ui-bridge 会发成 extension_ui_request，
 * 界面渲染成选项按钮），点一下就答完，答案原样回给模型。
 *
 * 只声明一个工具、说明写死常量：工具 schema 是每轮重复付的钱。
 */
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";

export const ASK_USER_TOOL_NAME = "ask_user";

/** 「推荐」后缀：UI 认它画高亮，模型回读时也能一眼认出。中英各一份。 */
export const RECOMMENDED_SUFFIX = "（推荐）";

const AskOption = Type.Union([
  Type.String(),
  Type.Object({
    label: Type.String({ description: "选项短标题（few words）" }),
    description: Type.Optional(Type.String({ description: "一句说明：选它的代价/影响" })),
  }),
]);

const AskParams = Type.Object({
  question: Type.String({ description: "要问的一句话（不带选项，选项放在 options 里）" }),
  options: Type.Array(AskOption, { description: "2–6 个可选答案；说得清影响就写 {label, description}" }),
  recommended: Type.Optional(Type.String({ description: "推荐哪个选项：必须与某个选项的 label 完全同名" })),
});

const MAX_OPTIONS = 6;

/** 注入系统提示词的那一句：工具本身不会让模型主动去问，规则才会。 */
export const ASK_GUIDELINE =
  "需要用户在几个方案里挑一个时，用 ask_user 给可点击的选项（选项写 {label, description?}，把推荐项的 label 填进 recommended），别在正文里做选择题";

/** 选项统一成「标签\n说明」：桥接只能传字符串数组，说明塞第二行交给界面排版。 */
function normalizeOption(option: string | { label?: string; description?: string }): { label: string; text: string } | null {
  const label = (typeof option === "string" ? option : option?.label ?? "").trim();
  if (!label) return null;
  const description = typeof option === "string" ? "" : (option.description ?? "").trim();
  return { label, text: description ? label + "\n" + description : label };
}

/** 把 guideline 塞进系统提示词：已有的不重复加，前缀缓存不抖。 */
export function askGuidelines(existing: readonly string[]): string[] {
  return existing.includes(ASK_GUIDELINE) ? [] : [ASK_GUIDELINE];
}

export interface DesktopAskOptions {
  /** 设置项关掉时整个扩展不注册（实验开关跟着 loopEnabled 走）。 */
  isEnabled?: () => boolean;
}

function textOf(value: string) {
  return [{ type: "text" as const, text: value }];
}

export function createDesktopAskFactory(options?: DesktopAskOptions): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    if (options?.isEnabled && !options.isEnabled()) return;

    pi.on("before_agent_start", (event) => {
      const existing = event.systemPromptOptions.promptGuidelines ?? [];
      const missing = askGuidelines(existing);
      if (missing.length === 0) return;
      event.systemPromptOptions.promptGuidelines = [...existing, ...missing];
    });

    pi.registerTool({
      name: ASK_USER_TOOL_NAME,
      label: "问用户（选项）",
      description: "不确定就问，别猜：把问题给成 2–6 个可点击的选项，用户点一下答完。异步等待回答。",
      parameters: AskParams,
      // 必须默认激活：defaultActive:false 会把工具从模型的工具列表里摘掉，
      // 模型看不到 ask_user 就永远不会弹选项（用户只剩打字这一条路）。
      defaultActive: true,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const question = params.question.trim();
        const raw = params.options
          .map(normalizeOption)
          .filter((item): item is { label: string; text: string } => item !== null);
        if (!question || raw.length < 2) {
          return {
            content: textOf("ask_user 需要一句问题和至少 2 个选项（问不出选项就说明还没想清楚，先自己查）。"),
            details: { kind: "ask-user", ok: false, error: "E_ASK_INVALID" },
          };
        }
        const options = raw.slice(0, MAX_OPTIONS);
        const recommended = params.recommended?.trim();
        // 推荐项必须真在选项里：否则高亮没有落点，模型会以为人点的是别的。
        const marked = options.map((item) =>
          recommended && item.label === recommended ? item.text + RECOMMENDED_SUFFIX : item.text,
        );
        const answer = await ctx.ui.select(question, marked);
        if (!answer) {
          return {
            content: textOf("用户取消了提问（没选）。不要替他假设答案，先按现状继续或换一种更小的问题。"),
            details: { kind: "ask-user", ok: true, cancelled: true },
          };
        }
        // 界面回传的是带说明/推荐后缀的那一行：换回干净 label，模型拿到的是可引用的小标签。
        const chosen = options.find((item) => answer === item.text || answer === item.text + RECOMMENDED_SUFFIX);
        const label = chosen ? chosen.label : answer.split("\n")[0].replace(RECOMMENDED_SUFFIX, "").trim();
        return {
          content: textOf("用户选择：" + label),
          details: { kind: "ask-user", ok: true, answer: label },
        };
      },
    });
  };
}

export function desktopAskInlineExtension(options?: DesktopAskOptions): InlineExtension {
  return { name: "desktop-ask", factory: createDesktopAskFactory(options) };
}
