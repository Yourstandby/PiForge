import test from "node:test";
import assert from "node:assert/strict";
import { buildPrefixSnapshot, diffPrefixSnapshots, isExpectedPrefixChange } from "./prompt-prefix.ts";
import { stabilizeCodemodeSection, type CodemodeSectionLatch } from "./codemode-prefix-section.ts";
import { stabilizeMcpSection, type McpSectionLatch } from "./mcp-prefix-section.ts";
import { isPrefixInvalidated, resolveTokenGuards } from "../lib/token-guard.ts";

/**
 * 回归锁：按需连接的 MCP 命名空间从 connecting 变成 connected 后，
 * 经过稳定层收敛的前缀必须**逐字节一致** —— 前缀失效横幅（"system prompt 变化：custom_sections"）
 * 不能再出现。
 */
const MCP_PENDING = "- mcp__fast_anything (codemode)";
const MCP_CONNECTED =
  "- mcp__fast_anything (codemode): fast-anything speeds up Python apps by porting hot functions.";
const CODEMODE_PENDING = [
  "### `read`",
  "read(args {path}) → text",
  "",
  "Tools scripts can call: read",
  "",
  "Namespaces of tools scripts can call; a namespace is not a tool, api(\"<namespace>\") shows its tools:",
  "- mcp__fast_anything (connecting: its tools are not listed yet; a call to one by name waits for it)",
].join("\n");
const CODEMODE_CONNECTED = [
  "### `read`",
  "read(args {path}) → text",
  "",
  "Tools scripts can call: read",
  "",
  "Namespaces of tools scripts can call; a namespace is not a tool, api(\"<namespace>\") shows its tools:",
  "- mcp__fast_anything: fast-anything speeds up Python apps by porting hot functions.",
].join("\n");

test("MCP 连上后前缀字节不变，前缀失效提示不再触发", () => {
  let mcpLatch: McpSectionLatch | null = null;
  let codemodeLatch: CodemodeSectionLatch | null = null;
  const turn = (connecting: boolean) => {
    const mcp = stabilizeMcpSection(connecting ? MCP_PENDING : MCP_CONNECTED, mcpLatch);
    mcpLatch = mcp.latch;
    const codemode = stabilizeCodemodeSection(connecting ? CODEMODE_PENDING : CODEMODE_CONNECTED, codemodeLatch);
    codemodeLatch = codemode.latch;
    return buildPrefixSnapshot(
      { sections: { mcp_servers: mcp.section as string, codemode: codemode.section as string }, appendSystemPrompt: "stable" },
      ["bash", "codemode", "read"]
    );
  };

  const first = turn(true);
  const second = turn(false);
  const diff = diffPrefixSnapshots(first, second);
  assert.equal(diff.identical, true, `第二轮仍判为变化：${diff.summary}`);
  assert.equal(isExpectedPrefixChange(diff, []), true);

  // 审计侧同样不应产生 prefix-invalidated 提示。
  const audit = {
    turns: 2,
    stableTurns: 2,
    expectedChanges: 0,
    unexpectedChanges: 0,
    lastChange: undefined,
  };
  assert.equal(isPrefixInvalidated(audit), false);
  const hints = resolveTokenGuards({ contextTokens: 72_000, prefixAudit: audit, hasMessages: true });
  assert.equal(
    hints.some((hint) => hint.kind === "prefix-invalidated"),
    false
  );
});
