/**
 * Inline pi extension: 把「自主决策约束」注入 system prompt。
 *
 * 与 desktop-collab-guidance 同一注入点（systemPromptOptions.promptGuidelines）、
 * 同一个开关（协作协议总开关），内容全是常量 → 前缀缓存稳定。
 *
 * 为什么需要它：默认人格太「礼貌」—— 子 Agent 崩溃后主 Agent 只汇报不动手，
 * 把每一次失败都变成一次人工确认。这几条把「先自己选一条可回滚的路」变成
 * 默认动作，并把「必须问人」收窄成硬边界清单。
 */
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { AUTONOMY_GUIDELINES } from "./prompts/autonomy.ts";

export function createDesktopAutonomyFactory(
  options?: { enabled?: () => boolean }
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", (event) => {
      if (options?.enabled && !options.enabled()) return;
      const systemPromptOptions = event.systemPromptOptions;
      const existing = systemPromptOptions.promptGuidelines ?? [];
      const missing = AUTONOMY_GUIDELINES.filter((line) => !existing.includes(line));
      if (missing.length === 0) return;
      systemPromptOptions.promptGuidelines = [...existing, ...missing];
    });
  };
}

export function desktopAutonomyInlineExtension(options?: {
  enabled?: () => boolean;
}): InlineExtension {
  return {
    name: "desktop-autonomy",
    factory: createDesktopAutonomyFactory(options),
  };
}
