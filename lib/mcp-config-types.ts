/**
 * Pure-type surface split out of the runtime module.
 *
 * Client components only need these types; importing them from the runtime module
 * (which imports fs/path/SDK) drags node built-ins into the browser bundle and
 * Turbopack fails with "Module not found: Can't resolve 'fs'".
 */
export type McpTransportType = "stdio" | "http" | "sse";

export interface McpServerConfig {
  id: string; // unique key in mcpServers dictionary
  name?: string;
  transport?: McpTransportType; // default "stdio"
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string; // Streamable HTTP endpoint
  disabled?: boolean;
  type?: "stdio" | "http";
  enabled?: boolean;
  exposure?: "direct" | "codemode" | "codemode-deferred" | "deferred" | "hidden";
  headers?: Record<string, string>;
  cwd?: string;
  oauth?: Record<string, unknown>;
  auth?: { provider: string };
  toolExposure?: Record<string, string>;
  timeout?: number;
}

export interface McpConfigFile {
  mcpServers?: Record<string, Omit<McpServerConfig, "id">>;
  [key: string]: unknown;
}

export interface McpServerStatus extends McpServerConfig {
  scope: "global" | "project";
  status: "connected" | "disconnected" | "error" | "disabled";
  toolsCount?: number;
  errorMessage?: string;
}
