/**
 * Inline pi extension: `bg_task` / `bg_status` / `/task` —— 后台任务派活。
 *
 * 为什么在 Host 里内联注册，而不是靠 `~/.pi/agent/settings.json` 的 `packages`：
 *   1. 那份注册只存在于本机用户目录——换机器、重装、换用户即失效；
 *   2. Host 用 `extensionFactories` 建会话（见 rpc-manager.ts），这种形态下
 *      用户包注册实测不生效：会话工具列表里没有 `bg_task`。
 * 内联注册后它跟着 Host bundle 走，dev 与打包版行为一致，且不需要用户配置。
 *
 * 源码仍在 `pi-extensions/bg-task`（同一份代码可单独 `npm i` 给纯 pi 用），
 * 这里只做挂载，不复制实现。
 *
 * 设置项 `bgTaskEnabled === false` 时整个扩展不注册（工具 schema + 提示词一起消失）；
 * 改动从新会话起生效。
 */
import bgTaskExtension from "../pi-extensions/bg-task/index.ts";
import type { InlineExtension } from "./sdk-adapter.ts";

export interface BgTaskExtensionOptions {
  /** 默认开：不写就是 undefined，读取侧按 true 处理。 */
  enabled?: () => boolean;
}

export function desktopBgTaskInlineExtension(
  options: BgTaskExtensionOptions = {},
): InlineExtension {
  return {
    name: "desktop-bg-task",
    factory: (pi) => {
      if (options.enabled?.() === false) return;
      bgTaskExtension(pi);
    },
  };
}
