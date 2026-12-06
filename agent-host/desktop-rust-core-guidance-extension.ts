/**
 * Inline pi extension: 把「重活优先用 Rust 侧件（MCP 工具）」注入 system prompt。
 *
 * 注入点与 desktop-collab-guidance / desktop-output-style 相同：
 * systemPromptOptions.promptGuidelines。
 *
 * 只在侧件真的可用时才注入（enabled 由 MCP 配置决定）：没装侧件却教模型去调
 * search_text，只会换来一串「工具不存在」的重试。
 */
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { RUST_CORE_GUIDELINES } from "./prompts/rust-core.ts";

export function createDesktopRustCoreGuidanceFactory(
  options?: { enabled?: () => boolean },
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", (event) => {
      if (options?.enabled && !options.enabled()) return;
      const systemPromptOptions = event.systemPromptOptions;
      const existing = systemPromptOptions.promptGuidelines ?? [];
      const missing = RUST_CORE_GUIDELINES.filter((line) => !existing.includes(line));
      if (missing.length === 0) return;
      systemPromptOptions.promptGuidelines = [...existing, ...missing];
    });
  };
}

export function desktopRustCoreGuidanceInlineExtension(options?: {
  enabled?: () => boolean;
}): InlineExtension {
  return {
    name: "desktop-rust-core-guidance",
    factory: createDesktopRustCoreGuidanceFactory(options),
  };
}
