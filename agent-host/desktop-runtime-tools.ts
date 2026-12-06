import type { ToolInfo } from "../lib/pi-types.ts";
import { effectiveToolsForMode, type AgentMode, type ToolPreset } from "../lib/approval-policy.ts";
import { DOMAIN_TOOL_NAMES, enabledOnDemandDomains } from "../lib/domain-tools.ts";
import { BOARD_TOOL_NAME, CLASSIFY_DECISION_TOOL_NAME, GENERATE_IMAGE_TOOL_NAME } from "./aux-tool-names.ts";
import { TOOL_HISTORY_TOOL_NAME } from "./tool-outputs.ts";
import { PLAN_TOOL_NAME } from "../lib/plan-progress.ts";
import { TOOL_USE_TOOL_NAME } from "./tool-stubs.ts";

/** Auxiliary model tools are only declared once the user configured them. */
export interface AuxToolAvailability {
  image: boolean;
  decision: boolean;
}

export function isMcpTool(name: string): boolean {
  return name.startsWith("mcp__") || ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].includes(name);
}

/** Preserve native MCP exposure; selecting tools must not declare script-only tools. */
export function desktopRuntimeTools(mode: AgentMode, preset: ToolPreset, codemode: boolean, registered: ToolInfo[], active: string[] = [], aux?: AuxToolAvailability, platform: NodeJS.Platform = process.platform): string[] {
  // platform 保留在签名里：历史上 Windows 才声明 powershell，现在它收进 shell 多态工具，
  // 平台差异由 shell 的 action 表（exec 只在 win32 注册）决定。
  void platform;
  // 声明集合只跟 preset 走，**与模式无关**：plan 模式也声明同一份工具
  // （只读约束在执行期拦截，见 desktop-approval-extension 的 tool_call）。
  // 唯一因为模式而变的前缀字节，会在切换那一轮把整段历史缓存作废。
  const names = effectiveToolsForMode(mode, preset);
  if (preset === "none") return names;
  for (const tool of registered) {
    // Native tool_search records deferred/codemode activations in the session.
    // Keep those declarations across prompts without exposing hidden tools.
    if (isMcpTool(tool.name) && (tool.exposure === "direct" ||
      (active.includes(tool.name) && ["deferred", "codemode"].includes(tool.exposure ?? "")))) names.push(tool.name);
  }
  if (registered.some((tool) => tool.name === "tool_search")) names.push("tool_search");
  // 存根的点名加载通道（MCP 直曝 / 插件工具只能靠它拉回来）。
  if (registered.some((tool) => tool.name === TOOL_USE_TOOL_NAME)) names.push(TOOL_USE_TOOL_NAME);
  // 多态工具：默认全常驻；被 `PIFORGE_ON_DEMAND_DOMAINS` 点名的域要等
  // `tool_search` 激活（active）后才声明 —— 这一变化只发生一次，之后 latched
  // loadout 保证前缀字节稳定。核心域（browser/shell/fleet/memory/orchestrator）
  // 一视同仁，是否按需只由开关决定。
  const onDemand = enabledOnDemandDomains();
  for (const domain of DOMAIN_TOOL_NAMES) {
    if (!registered.some((tool) => tool.name === domain)) continue;
    if (onDemand.includes(domain) && !active.includes(domain)) continue;
    names.push(domain);
  }
  // Oversized tool outputs are persisted; the agent reads them back by page.
  if (registered.some((tool) => tool.name === TOOL_HISTORY_TOOL_NAME)) names.push(TOOL_HISTORY_TOOL_NAME);
  /**
   * 协作黑板：注册即声明。
   *
   * 扩展里 defaultActive 管不到这里 —— applyAgentMode 会用 setActiveToolsByName
   * 把 active 集合整体换成这份名单，名单里没有 board 就等于会话里没有这个工具。
   * 结果是派发指令让主 Agent「用 board post 回一条 answer」，它却根本没有这个工具：
   * 回答只留在自己的 transcript 里，协作面板永远空白（人看到的就是"发了没反应"）。
   */
  if (registered.some((tool) => tool.name === BOARD_TOOL_NAME)) names.push(BOARD_TOOL_NAME);
  // 计划进度：注册即声明。设置项关掉时扩展根本不注册，这里自然拿不到名字 ——
  // 关闭是「整条链路消失」，不是「声明了但不用」。
  if (registered.some((tool) => tool.name === PLAN_TOOL_NAME)) names.push(PLAN_TOOL_NAME);
  // Sandboxed plugins: always visible when the plugin manager loaded them.
  // plan 模式同样声明（一致性优先于「少声明几个」）——它们的写请求由执行期拦截挡下。
  for (const tool of registered) {
    if (tool.name.startsWith("plugin__")) names.push(tool.name);
  }
  // Auxiliary model lanes: declared only when a model is configured, so a
  // session without them pays no prompt tokens for their schemas.
  if (aux?.image && registered.some((tool) => tool.name === GENERATE_IMAGE_TOOL_NAME)) names.push(GENERATE_IMAGE_TOOL_NAME);
  if (aux?.decision && registered.some((tool) => tool.name === CLASSIFY_DECISION_TOOL_NAME)) names.push(CLASSIFY_DECISION_TOOL_NAME);
  if (codemode && registered.some((tool) => tool.name === "codemode")) names.push("codemode");
  return [...new Set(names)];
}
