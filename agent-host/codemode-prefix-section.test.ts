import test from "node:test";
import assert from "node:assert/strict";
import {
  CODEMODE_SECTION,
  codemodeSectionSignature,
  stabilizeCodemodeSection,
  type CodemodeSectionLatch,
} from "./codemode-prefix-section.ts";

const HEAD = [
  "### `read`",
  "read(args {path}) → text",
  "",
  "Tools scripts can call: read",
  "",
  "Namespaces of tools scripts can call; a namespace is not a tool, api(\"<namespace>\") shows its tools:",
];

/** 第一轮：MCP 命名空间还没连上，带 connecting 注记。 */
const FIRST_TURN = [
  ...HEAD,
  "- mcp__fast_anything (connecting: its tools are not listed yet; a call to one by name waits for it)",
  "- mcp__piforge_core (connecting: its tools are not listed yet; a call to one by name waits for it)",
].join("\n");

/** 连上之后：注记消失，描述补进来（长度变化还会改别的行的截断宽度）。 */
const AFTER_CONNECT = [
  ...HEAD,
  "- mcp__fast_anything: fast-anything speeds up Python apps by porting hot functions.",
  "- mcp__piforge_core: PiForge core tools for the desktop app.",
].join("\n");

test("段名与 SDK 的 codemode 扩展一致", () => {
  assert.equal(CODEMODE_SECTION, "codemode");
});

test("签名只看命名空间与工具声明，忽略连接状态 / 描述", () => {
  assert.equal(codemodeSectionSignature(FIRST_TURN), "tool:read,ungrouped:read,ns:mcp__fast_anything,ns:mcp__piforge_core");
  assert.equal(codemodeSectionSignature(AFTER_CONNECT), codemodeSectionSignature(FIRST_TURN));
});

test("命名空间增删会让签名变化", () => {
  const withOne = [...HEAD, "- mcp__fast_anything (connecting: its tools are not listed yet)"].join("\n");
  assert.notEqual(codemodeSectionSignature(withOne), codemodeSectionSignature(FIRST_TURN));
});

test("连接带来的字节变化被锁存，前缀缓存不被打破", () => {
  const first = stabilizeCodemodeSection(FIRST_TURN, null);
  assert.equal(first.section, FIRST_TURN);
  const second = stabilizeCodemodeSection(AFTER_CONNECT, first.latch);
  assert.equal(second.section, FIRST_TURN, "应沿用锁存字节");
  assert.deepEqual(second.latch, first.latch);
  assert.equal(stabilizeCodemodeSection(AFTER_CONNECT, second.latch).section, FIRST_TURN);
});

test("声明 / 命名空间变化也不再改字节（整会话冻结）", () => {
  const first = stabilizeCodemodeSection(FIRST_TURN, null);
  const changed = [...HEAD, "### `mcp__x`", "- mcp__fast_anything (connecting: its tools are not listed yet)"].join("\n");
  const next = stabilizeCodemodeSection(changed, first.latch as CodemodeSectionLatch);
  assert.equal(next.section, FIRST_TURN);
  assert.deepEqual(next.latch, first.latch);
});

test("段消失时原样返回，锁存保持不变", () => {
  const latch: CodemodeSectionLatch = {
    signature: codemodeSectionSignature(FIRST_TURN),
    section: FIRST_TURN,
  };
  assert.equal(stabilizeCodemodeSection(undefined, latch).latch, latch);
  assert.equal(stabilizeCodemodeSection("", latch).latch, latch);
});
