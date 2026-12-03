/**
 * 一次性把 Rust 侧件的 MCP 条目补进用户的 mcp.json —— 只在缺失时补。
 *
 * 为什么不硬编码进代码默认值：mcp.json 是用户文件，他删掉就是不想用；我们可以
 * 「第一次帮你配好」，但不能每次启动都塞回去。所以用 seeded 标记：
 *   1. 已经扫过一遍（标记存在）→ 什么都不做，即便用户删了条目；
 *   2. 没扫过且条目缺失、二进制在 → 补上，写标记；
 *   3. 没扫过但二进制不在 → 只写标记（免得以后装了二进制又「悄悄」冒出个新 server）。
 *
 * 路径解析顺序：env → 打包 resources → 开发树。和 availability.ts 找 rpi 同一思路。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readMcpConfig, writeMcpConfig, type McpConfigFile } from "../lib/mcp-config.ts";
import type { LoadedMcpConfig } from "./sdk-adapter.ts";

const SERVER_ID = "piforge-core";
/** 配置根上的标记：这东西我们只播种一次。 */
export const SEEDED_FLAG = "piforgeCoreSeeded";

export interface RecommendMcpResult {
  written: boolean;
  binaryPath: string | null;
  skipped?: "already-seeded" | "exists" | "unreadable" | "write-failed" | "no-binary";
}

export interface RecommendMcpOptions {
  /** 只读 env 快照：不用 NodeJS.ProcessEnv，测试才敢传纯对象。 */
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  resourcesPath?: string | null;
  projectRoot?: string;
}

function binaryNames(): string[] {
  return process.platform === "win32"
    ? ["piforge-core-mcp.exe", "piforge-core-mcp"]
    : ["piforge-core-mcp"];
}

/** env PIFORGE_CORE_MCP > resources/piforge-core > 开发树 rust-core/target/release。 */
export function resolveCoreMcpBinary(options: RecommendMcpOptions = {}): string | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const candidates: string[] = [];
  const explicit = env.PIFORGE_CORE_MCP?.trim();
  if (explicit) candidates.push(explicit);
  const resources = options.resourcesPath ?? env.PIFORGE_RESOURCES_PATH?.trim();
  if (resources) {
    for (const name of binaryNames()) candidates.push(join(resources, "piforge-core", name));
  }
  // cargo 的 target 目录可能被全局改写（本机就指向 AppData），必须认这个变量，
  // 否则开发机上明明编译好了却报「没找到二进制」。
  const cargoTarget = env.CARGO_TARGET_DIR?.trim();
  if (cargoTarget) {
    for (const name of binaryNames()) candidates.push(join(cargoTarget, "release", name));
  }
  const projectRoot = options.projectRoot ?? process.cwd();
  for (const name of binaryNames()) {
    candidates.push(join(projectRoot, "rust-core", "target", "release", name));
  }
  return candidates.find((candidate) => exists(candidate)) ?? null;
}

export function ensureRecommendedMcpServer(
  agentDir: string,
  options: RecommendMcpOptions = {},
): RecommendMcpResult {
  const binaryPath = resolveCoreMcpBinary(options);
  // 读失败会回落成空配置（见 lib/mcp-config），by design 不抛。
  const config = readMcpConfig("global", undefined, { agentDir });
  const file = config as Record<string, unknown>;
  if (file[SEEDED_FLAG] === true) return { written: false, binaryPath, skipped: "already-seeded" };

  const servers = (file.mcpServers ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...file, [SEEDED_FLAG]: true };
  let written = false;
  if (!servers[SERVER_ID] && binaryPath) {
    next.mcpServers = {
      ...servers,
      // 只读搜索/统计：直接声明给模型，不走 tool_search（否则每条 prompt 都要先搜一次）。
      [SERVER_ID]: { command: binaryPath, args: [], exposure: "direct" },
    };
    written = true;
  }
  try {
    writeMcpConfig("global", next as McpConfigFile, undefined, { agentDir });
  } catch {
    return { written: false, binaryPath, skipped: "write-failed" };
  }
  if (written) return { written: true, binaryPath };
  return { written: false, binaryPath, skipped: binaryPath ? "exists" : "no-binary" };
}

/**
 * codemode `only` 模式下给侧件换一个暴露方式。
 *
 * SDK 的规则（agent-session.js `_getCallableTools`）：脚本里能调的只有
 * `codemode` / `deferred` 暴露的工具，加上**当前 active** 的 `direct` 工具。
 * 而 `only` 模式的全部意义就是不给模型声明任何工具 —— 于是 `direct` 的侧件
 * 在 `only` 模式里脚本也调不到，正好砸在唯一还在用脚本的场景上。
 *
 * 所以：`only` 时把侧件改成 `codemode` 暴露（脚本永远可调、不进模型工具表）；
 * 其它模式保持 `direct`（直接声明给模型，同时脚本也能用）。
 */
export function applyCoreExposureForMode(
  loaded: LoadedMcpConfig,
  mode: "on" | "only",
): LoadedMcpConfig {
  if (mode !== "only") return loaded;
  const servers = loaded.servers.map((entry) =>
    entry.name === SERVER_ID
      ? { ...entry, config: { ...entry.config, exposure: "codemode" as const } }
      : entry,
  );
  return { ...loaded, servers, autoEnableCodemode: true };
}

/** 会话侧判断：配置里有没有这条启用中的 server（决定要不要注入提示词）。 */
export function hasCoreMcpServer(config: unknown): boolean {
  if (!config || typeof config !== "object") return false;
  const servers = (config as { mcpServers?: unknown }).mcpServers;
  if (!servers || typeof servers !== "object") return false;
  const entry = (servers as Record<string, unknown>)[SERVER_ID];
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Record<string, unknown>;
  if (record.disabled === true || record.enabled === false) return false;
  return typeof record.command === "string" && record.command.trim().length > 0;
}
