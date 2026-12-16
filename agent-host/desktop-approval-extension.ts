/**
 * Inline pi extension: Ask-mode confirms for bash/write/edit.
 */
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import {
  askBlockResult,
  needsAskConfirm,
  summarizeToolCall,
  PLAN_MODE_SYSTEM_PROMPT,
  RESPONSE_LANGUAGE_PROMPT,
  type AgentMode,
  type ToolPreset,
  PLAN_TOOLS,
} from "../lib/approval-policy.ts";
import { PLAN_TOOL_NAME } from "../lib/plan-progress.ts";
import { desktopRuntimeTools, isMcpTool } from "./desktop-runtime-tools.ts";
import { createDelegateRound, guardToolCall } from "./delegate-gate.ts";
import {
  STATIC_CWD_SECTION,
  buildPrefixSnapshot,
  canonicalToolOrder,
  diffPrefixSnapshots,
  emptyPrefixAudit,
  estimatePrefixTokens,
  isExpectedPrefixChange,
  recordPrefixChange,
  userContextBlock,
  type PrefixAudit,
  type PrefixSnapshot,
} from "./prompt-prefix.ts";
import {
  MCP_SERVERS_SECTION,
  stabilizeMcpSection,
  type McpSectionLatch,
} from "./mcp-prefix-section.ts";
import {
  CODEMODE_SECTION,
  stabilizeCodemodeSection,
  type CodemodeSectionLatch,
} from "./codemode-prefix-section.ts";
import {
  TOOL_USE_TOOL_NAME,
  buildToolStubs,
  selectDeclaredTools,
  toolStubPromptSection,
} from "./tool-stubs.ts";
import {
  DOMAIN_TOOL_NAMES,
  enabledOnDemandDomains,
  isDiscoveryOnlyDomain,
  PLAN_READONLY_LEGACY_TOOLS,
  isPlanAllowedDomainCall,
} from "../lib/domain-tools.ts";
import { Type } from "typebox";

export type AgentModeRef = {
  current: AgentMode;
  toolPreset?: ToolPreset;
  codemodeEnabled?: boolean;
  /** 会话工作目录：只给用户消息用，不进 system prompt。 */
  getCwd?: () => string | undefined;
  /** 模型点名要用、但当前只发了存根的工具（下一轮完整声明）。 */
  requestedTools?: Set<string>;
  /**
   * 可关的提示词附加项（设置项控制，默认都开）。关掉只影响 system prompt 的
   * 静态段落，不改工具、不改上下文长度。
   */
  promptAddons?: { outputStyle?: boolean; responseLanguage?: boolean; collab?: boolean };
  /** 前缀棘轮审计（每轮 before_agent_start 更新，get_state 上报）。 */
  prefixAudit?: PrefixAudit;
};

/**
 * 前缀缓存友好：默认只带这几个"日常够用"的工具，把工具定义从 30+ 降到 ≤6。
 * 其余工具（MCP / 生图 / 决策 / 子 Agent / herdr / 插件 / tool_search / memory…）
 * 只在"上一轮真的用过"时才重新纳入，且最终列表按字母序固定下来，
 * 保证同一状态下序列化出来的工具数组字节级一致。
 */
const CORE_TOOLS = ["bash", "edit", "read", "write"];

/** 每条用户消息尾部携带的易变状态块（display:false，不进对话记录）。 */
function contextMessage(content: string) {
  return { customType: "desktop-context", content, display: false as const };
}

export function createDesktopApprovalFactory(modeRef: AgentModeRef): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    /** 最近实际调用过的工具（跨轮次保留）：用来决定是否放开扩展工具。 */
    const recentlyUsedTools = new Set<string>();
    /** 模型通过 `desktop_use_tool` 点名的工具（跨轮次保留）。 */
    const requestedTools = (modeRef.requestedTools ??= new Set<string>());
    /**
     * A 主闸（派活闸门）的本轮事实：落盘路径 + 本轮派没派活。开关见 `PIFORGE_DELEGATE`，
     * 没开闸时 `guardToolCall()` 直接返回 null —— 未开闸的行为一字不改。
     */
    const delegateRound = createDelegateRound();

    /**
     * 存根的「点名加载」通道。
     * 只做两件事：校验工具存在 → 加进 active（下一轮本扩展会把它完整声明）。
     */
    pi.registerTool({
      name: TOOL_USE_TOOL_NAME,
      label: "Use Tool",
      description:
        "Load the full definition of a tool listed as a stub, so it can be called on the next turn.",
      promptSnippet: "Load a stubbed tool by name",
      promptGuidelines: [
        "When the needed tool is only listed as a stub, call desktop_use_tool with its exact name first, then call it on the next turn.",
      ],
      parameters: Type.Object({
        name: Type.String({ description: "Exact tool name from the stub list." }),
      }),
      defaultActive: true,
      async execute(_toolCallId, params) {
        const name = String(params.name ?? "").trim();
        const exists = pi.getAllTools().some((tool) => tool.name === name);
        if (!exists) {
          return {
            content: [{ type: "text" as const, text: `Unknown tool: ${name}` }],
            details: { ok: false, name },
          };
        }
        requestedTools.add(name);
        const active = pi.getActiveTools();
        // 工具列表始终保持字典序 + 去重：工具 schema 的序列化顺序必须稳定，
        // 否则每次动态加载工具都会把 prompt cache 前缀打散。
        if (!active.includes(name)) pi.setActiveTools(canonicalToolOrder([...active, name]));
        return {
          content: [
            {
              type: "text" as const,
              text: `Loaded ${name}. Its full definition is available from the next turn.`,
            },
          ],
          details: { ok: true, name },
        };
      },
    });
    /**
     * 工具装载锁定（前缀缓存）：
     * `getAllTools()` 的顺序会随 MCP 异步注册 / 重连而变，每次都重算就有机会
     * 排出不同顺序 → 工具数组字节变了，整条前缀缓存作废。
     * 这里把「决定装载的条件」做成 key：key 没变就**原样复用上一份数组**，
     * 不重算、不重排，保证同一状态下每次请求的工具声明字节级一致。
     */
    let latchedLoadout: { key: string; tools: string[] } | null = null;
    /**
     * MCP 段字节锁存（前缀缓存根治）：`sections.mcp_servers` 由 MCP 扩展每轮按 live
     * 状态重渲染，间接服务器（codemode / deferred）第一轮不等连接 → 描述缺失，
     * 连上后 `connection.instructions` 补进来，这段字节就变了 → 整段历史按未命中重发。
     * 按「服务器名 + 暴露方式」签名锁存：签名不变就沿用旧字节，真改了配置才换一次。
     */
    let latchedMcpSection: McpSectionLatch | null = null;
    /**
     * codemode 段字节锁存（同 mcp_servers 的根治）：按需连接的 MCP 命名空间每轮在
     * `- mcp__x (connecting: …)` 与 `- mcp__x: 描述` 之间翻转，且连接注记长度会改变
     * 所有命名空间行的截断宽度 → 整段前缀失效。签名不变就沿用首轮字节。
     */
    let latchedCodemodeSection: CodemodeSectionLatch | null = null;
    /**
     * 前缀审计：记录上一轮真正发出去的前缀各段内容。
     * 缓存被打破时能直接告诉你是哪一段在动，而不是只给一个哈希。
     *   PIFORGE_DEBUG_PREFIX=1 npm run dev:electron
     */
    let lastPrefix: PrefixSnapshot | null = null;

    pi.on("before_agent_start", (event) => {
      delegateRound.reset();
      const preset = modeRef.toolPreset ?? "default";
      const registered = pi.getAllTools();
      const available = desktopRuntimeTools(
        modeRef.current,
        preset,
        modeRef.codemodeEnabled ?? false,
        registered,
        pi.getActiveTools(),
      );
      /**
       * 动态工具存根（第四维度）：
       * 扩展工具 > 5 个时不再全量声明，只给「名字 + 一句话」的目录；
       * 模型通过 `tool_search` 激活（active）或真的用过（used）某个工具后，
       * 下一轮才把它的完整 schema 注入 —— 这也是唯一值得翻新前缀的实质性变化。
       */
      const coreTools = available.filter((name) => CORE_TOOLS.includes(name));
      /**
       * 常驻工具：永远声明。
       * - `tool_search` / `desktop_use_tool`：存根的激活通道，不声明就是死路；
       * - `spawn_agent` / `herdr_spawn`：两个 Agent 派生原语。它们一被存根，模型就再也
       *   派不出子 Agent / 舰队（只能串行 bash），而「Agents 面板没反应」正是这个后果。
       */
      const pinnedTools = [
        ...(registered.some((tool) => tool.name === "tool_search") ? ["tool_search"] : []),
        ...(registered.some((tool) => tool.name === TOOL_USE_TOOL_NAME) ? [TOOL_USE_TOOL_NAME] : []),
        // 计划进度原语：提示词要求模型主动调它，一旦被存根（只留名字）模型就不会用了
        // → 进度卡片永远空着。它必须常驻，且各模式都常驻（模式间前缀才能字节一致）。
        ...(registered.some((tool) => tool.name === PLAN_TOOL_NAME) ? [PLAN_TOOL_NAME] : []),
        // 多态工具：没被开关点名的恒常驻；被点名的只在激活后常驻（否则模型刚拿到又失去）。
        // 按需发现域（browser/fleet/memory/orchestrator）永不进常驻：只在 codemode 段列命名空间。
        ...DOMAIN_TOOL_NAMES.filter(
          (name) =>
            !((modeRef.codemodeEnabled ?? false) && isDiscoveryOnlyDomain(name)) &&
            registered.some((tool) => tool.name === name) &&
            (!enabledOnDemandDomains().includes(name) || pi.getActiveTools().includes(name))
        ),
      ];
      const extensionTools = available.filter(
        (name) => !CORE_TOOLS.includes(name) && !pinnedTools.includes(name),
      );
      const activeExtensionTools = pi
        .getActiveTools()
        .filter((name) => extensionTools.includes(name));
      const usedExtensionTools = [...new Set([...recentlyUsedTools, ...requestedTools])].filter(
        (name) => extensionTools.includes(name),
      );
      const selection = selectDeclaredTools({
        coreTools,
        extensionTools,
        activeExtensionTools,
        usedExtensionTools,
        pinnedTools,
      });
      /**
       * 预设 none 保持原样（本身就是静态小集合）。
       * plan 模式**不**再单独走全量装载：那会让 plan ↔ full 的工具数组完全不同，
       * 切换一次整段前缀缓存作废。plan 的只读约束由下面 tool_call 里的执行期拦截
       * 保证（PLAN_TOOLS / isPlanAllowedDomainCall），不靠工具缺席。
       */
      const keepFullLoadout = preset === "none";

      /**
       * 装载 key：模式 / 预设 / codemode / 已注册工具集合 / 已激活工具集合 / 实际声明的工具集。
       * `active` 必须入 key：`tool_search` 会在 SDK 侧把 deferred 工具拉进 active，
       * 若锁存不感知，下一轮就会把它重新“摁回去”（模型刚拿到的工具凭空消失）。
       */
      const loadoutKey = [
        modeRef.current,
        preset,
        modeRef.codemodeEnabled ? "codemode" : "-",
        keepFullLoadout ? "full" : selection.stubsActive ? "stubs" : "flat",
        `declared:${canonicalToolOrder(selection.declared).join(",")}`,
        canonicalToolOrder(registered.map((tool) => tool.name)).join(","),
        `active:${canonicalToolOrder(pi.getActiveTools()).join(",")}`,
      ].join("|");

      let tools: string[];
      if (latchedLoadout && latchedLoadout.key === loadoutKey) {
        tools = latchedLoadout.tools;
      } else {
        // 字典序是**强制**的：同一份集合永远只对应一种序列化顺序。
        tools = canonicalToolOrder(keepFullLoadout ? available : selection.declared);
        latchedLoadout = { key: loadoutKey, tools };
      }
      pi.setActiveTools(tools);

      /** 存根目录（只列未声明的那批，静态文本 → 与缓存兼容）。 */
      const stubSection =
        !keepFullLoadout && selection.stubsActive
          ? toolStubPromptSection(
              buildToolStubs(
                registered
                  .filter((tool) => selection.stubbed.includes(tool.name))
                  .map((tool) => ({ name: tool.name, description: tool.description })),
              ),
            )
          : "";
      if (stubSection) {
        const current = event.systemPromptOptions.appendSystemPrompt;
        event.systemPromptOptions.appendSystemPrompt = current
          ? `${current}\n\n${stubSection}`
          : stubSection;
      }

      /**
       * 回复语言：pi 默认 prompt 不约束语言，模型常在工具调用之间用英文复述
       * 计划（"Now the grouping logic + panel:"），中文对话里看着很割裂。
       * 静态文本，不含任何易变状态 → 不破坏前缀缓存；设置项可关（默认开）。
       */
      /**
       * 位置实验开关（第 3 步度量用，默认关）：
       *   PIFORGE_LANGUAGE_IN_MESSAGE=1 → 这 104 tok 从 system prompt 挪到每条用户消息。
       * 实测结论见 docs/measurements/README.md：前缀短 104 tok，但每条用户消息都多背
       * 104 tok，总成本更高，所以默认仍留在前缀。
       */
      const languageInMessage = process.env.PIFORGE_LANGUAGE_IN_MESSAGE === "1";
      if (!languageInMessage && modeRef.promptAddons?.responseLanguage !== false) {
        const current = event.systemPromptOptions.appendSystemPrompt;
        event.systemPromptOptions.appendSystemPrompt = current
          ? `${current}\n\n${RESPONSE_LANGUAGE_PROMPT}`
          : RESPONSE_LANGUAGE_PROMPT;
      }

      /**
       * 状态剥离（开关式，默认关）：把 system prompt 里的 cwd 换成固定文本，
       * 真实 cwd 跟用户消息走。
       *
       * 为什么默认关：pi 把 cwd 渲染成 system prompt 的**最后一段**，而 PiForge
       * 的一个会话 = 一个项目目录，cwd 在会话期间不变 → 它已经是稳定前缀的一部分，
       * 搬走反而是每轮多付十几 token。只有当上层开始往 prompt 里塞真的会变的
       * 状态（分支名、时间、选中文件…）时，才建议打开：
       *   PIFORGE_PREFIX_STRIP_CWD=1
       */
      const stripCwd = process.env.PIFORGE_PREFIX_STRIP_CWD === "1";
      if (stripCwd) {
        const sections = event.systemPromptOptions.sections ?? {};
        if (sections.cwd !== STATIC_CWD_SECTION) {
          event.systemPromptOptions.sections = { ...sections, cwd: STATIC_CWD_SECTION };
        }
      }
      /**
       * MCP 段字节稳定：只改 `sections` 里这一段的字节，不动 MCP 扩展的加载 / 发现路径
       * —— 工具照样是按需连接、经 codemode / tool_search 发现（见 mcp-prefix-section.ts）。
       */
      {
        const sections = event.systemPromptOptions.sections;
        const rendered = sections?.[MCP_SERVERS_SECTION];
        if (sections && rendered) {
          const stabilized = stabilizeMcpSection(rendered, latchedMcpSection);
          latchedMcpSection = stabilized.latch;
          if (stabilized.section !== rendered) {
            event.systemPromptOptions.sections = {
              ...sections,
              [MCP_SERVERS_SECTION]: stabilized.section as string,
            };
          }
        }
      }
      {
        const sections = event.systemPromptOptions.sections;
        const rendered = sections?.[CODEMODE_SECTION];
        if (sections && rendered) {
          const stabilized = stabilizeCodemodeSection(rendered, latchedCodemodeSection);
          latchedCodemodeSection = stabilized.latch;
          if (stabilized.section !== rendered) {
            event.systemPromptOptions.sections = {
              ...sections,
              [CODEMODE_SECTION]: stabilized.section as string,
            };
          }
        }
      }
      const contextBlock = stripCwd ? userContextBlock({ cwd: modeRef.getCwd?.() }) : null;
      // 实验：把回复语言约束放在用户消息侧（display:false，不进对话记录）。
      const messageBlock =
        languageInMessage && modeRef.promptAddons?.responseLanguage !== false
          ? [contextBlock, RESPONSE_LANGUAGE_PROMPT].filter(Boolean).join("\n\n")
          : contextBlock;

      /**
       * 前缀棘轮审计：同一会话里除「按需域首次激活」外，相邻两轮必须字节一致。
       * 不一致 → 整段历史缓存作废，所以这里既计数（get_state 里能看到）也告警。
       *   PIFORGE_DEBUG_PREFIX=1  打印每次变化的差异段
       */
      {
        const snapshot = buildPrefixSnapshot(event.systemPromptOptions, tools);
        const firstBuild = lastPrefix === null;
        const diff = diffPrefixSnapshots(lastPrefix, snapshot);
        lastPrefix = snapshot;
        // 首次建立前缀不算「变化」，之后只允许「按需域首次激活」这一种变化。
        const expected = firstBuild || isExpectedPrefixChange(diff, enabledOnDemandDomains());
        const audit = modeRef.prefixAudit ?? emptyPrefixAudit();
        modeRef.prefixAudit = firstBuild
          ? { ...audit, turns: audit.turns + 1, stableTurns: audit.stableTurns + 1 }
          : recordPrefixChange(audit, diff, expected);
        if (!diff.identical) {
          if (!expected) {
            console.warn("[prefix] UNEXPECTED change (cache invalidated)", {
              summary: diff.summary,
              toolsAdded: diff.toolsAdded,
              toolsRemoved: diff.toolsRemoved,
              sectionsChanged: diff.sectionsChanged,
              toolsReordered: diff.toolsReordered,
            });
          } else if (process.env.PIFORGE_DEBUG_PREFIX === "1") {
            console.log("[prefix] expected on-demand activation", {
              added: diff.toolsAdded,
              approxTokens: estimatePrefixTokens(snapshot),
            });
          }
        }
      }

      if (modeRef.current === "plan") {
        // 不改 system prompt：那是前缀里的字节，一改整段历史缓存就作废。
        // 改放尾部 message（display:false，不进对话记录）—— 前缀字节不变，
        // 只在 plan 期间每轮多背这一小段。
        const planBlock = messageBlock
          ? `${messageBlock}\n\n${PLAN_MODE_SYSTEM_PROMPT}`
          : PLAN_MODE_SYSTEM_PROMPT;
        return { message: contextMessage(planBlock) };
      }
      if (preset === "none") return { systemPrompt: "" };
      return messageBlock ? { message: contextMessage(messageBlock) } : undefined;
    });
    pi.on("tool_call", async (event, ctx) => {
      recentlyUsedTools.add(event.toolName);
      // A 主闸：跨顶层目录落盘、本轮又没有派活 → 直接返回工具错误（默认关闭，
      // 开关见 `PIFORGE_DELEGATE`；关着时这一行等于不存在）。
      const delegateBlock = guardToolCall(delegateRound, event.toolName, event.input);
      if (delegateBlock) return delegateBlock;
      // Native MCP can register tools asynchronously after a mode switch.
      // Enforce the desktop policy at execution as well as declaration time.
      if (modeRef.toolPreset === "none" && modeRef.current !== "plan") return askBlockResult();
      if (modeRef.current === "plan") {
        // plan 模式现在与执行模式声明同一份工具（前缀缓存优先），这里是唯一的
        // 只读闸门，所以拒绝理由要写清楚——"Blocked by user" 会误导模型重试。
        const allowed =
          PLAN_TOOLS.includes(event.toolName) ||
          PLAN_READONLY_LEGACY_TOOLS.has(event.toolName) ||
          isPlanAllowedDomainCall(event.toolName, event.input);
        if (!allowed) {
          return {
            block: true,
            reason: "Plan mode: planning only. Wait for the user to approve the plan, then execute.",
          };
        }
      }
      if (event.toolName === "codemode" && !modeRef.codemodeEnabled) return askBlockResult();
      const confirmMcp = modeRef.current === "ask" && isMcpTool(event.toolName);
      const confirmBg = modeRef.current === "ask" && event.toolName === "run_bg";
      if (!confirmMcp && !confirmBg && !needsAskConfirm(modeRef.current, event.toolName)) return;
      const ok = await ctx.ui.confirm(
        `允许 ${event.toolName}?`,
        summarizeToolCall(event.toolName, event.input)
      );
      if (!ok) return askBlockResult();
    });
  };
}

export function desktopApprovalInlineExtension(modeRef: AgentModeRef): InlineExtension {
  return {
    name: "desktop-approval",
    factory: createDesktopApprovalFactory(modeRef),
  };
}
