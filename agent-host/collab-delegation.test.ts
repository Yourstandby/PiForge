/**
 * 端到端判据：协作 lane 里的 Director 到底还剩哪些能力。
 *
 * 为什么不是只测 selectLaneTools：它是纯函数，测它只能证明算术对；真正会出事的
 * 是「接线没接上」—— 比如 rpc-manager 忘了调、或者传了错的泳道，纯函数照样全绿，
 * 而实机里 Director 依旧没有 spawn_agent。所以这里直接读真源码，锁住那条唯一的出口。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directorTools, seatTools, selectLaneTools, DELEGATE_TOOL_NAMES, WRITE_TOOL_NAMES } from "./collab-tool-policy.ts";

/** 一个接近真实的工具面：既有写文件、也有派活、还有只读与 MCP。 */
const FULL = [
  "read", "grep", "find", "ls",
  "edit", "write", "bash", "patch", "apply_patch",
  "spawn_agent", "fleet", "orchestrator", "loop_run",
  "codemode", "mcp__piforge_core__repo_stats",
];

test("协作 lane：Director 保留全部派活能力，只交出去写文件", () => {
  const tools = selectLaneTools("collab", FULL);
  for (const name of DELEGATE_TOOL_NAMES) {
    assert.ok(tools.includes(name), "协作里 Director 必须还能 " + name + "（这是它存在的理由）");
  }
  for (const name of WRITE_TOOL_NAMES) {
    assert.equal(tools.includes(name), false, "Director 不该有 " + name);
  }
  for (const name of ["read", "grep", "find", "ls", "codemode"]) {
    assert.ok(tools.includes(name), "只读与 codemode 要留着，不然既看不懂现场也跑不了测试：" + name);
  }
  assert.ok(tools.includes("mcp__piforge_core__repo_stats"), "MCP 工具不能被误伤");
});

test("solo lane 原样返回：普通会话不会被动到", () => {
  assert.deepEqual(selectLaneTools("solo", FULL), [...FULL]);
});

test("席位反过来：可以写、不可以再往下派", () => {
  const tools = seatTools(FULL);
  for (const name of DELEGATE_TOOL_NAMES) assert.equal(tools.includes(name), false, "席位不能再派：" + name);
  assert.ok(tools.includes("edit"), "席位要能改文件");
});

test("接线：applyAgentMode 是工具集的唯一出口，且必须经过 selectLaneTools", () => {
  const source = readFileSync(join(process.cwd(), "agent-host/rpc-manager.ts"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    source,
    /const tools = canonicalToolOrder\(selectLaneTools\(this\.collabLaneMode\(\), base\)\);[\s\S]{0,40}this\.inner\.setActiveToolsByName\(tools\);/,
    "applyAgentMode 里的裁剪接线被人改掉了 —— 纯函数会全绿，但实机 Director 会重新失去/多出能力",
  );
  /**
   * 除了那个出口，唯一的另一处 setActiveToolsByName 只加不减（[...effectiveTools, ...已有]），
   * 而"减"只发生在 selectLaneTools 里 —— 所以它绕不开裁剪，允许存在，但要被钉住：
   * 一旦有人把它改成直接覆盖工具集，工具集就会绕开泳道策略。
   */
  const direct = source.match(/setActiveToolsByName\(/g) ?? [];
  assert.equal(direct.length, 2, "setActiveToolsByName 出口数量变了，重新确认裁剪是否被绕开");
  assert.match(
    source,
    /inner\.setActiveToolsByName\(canonicalToolOrder\(\[\.\.\.effectiveTools, \.\.\.inner\.getActiveToolNames\(\)\]\)\);/,
    "会话创建处的工具集必须仍是只加不减，否则它会绕开泳道裁剪",
  );
});

test("派发指令与工具集口径一致：act 档明确允许 spawn_agent", () => {
  const source = readFileSync(join(process.cwd(), "lib/collab/dispatch-hints.ts"), "utf8");
  assert.match(source, /允许 spawn_agent/, "act 档必须把派活写进指令，否则模型不知道该派");
  assert.match(source, /不要 spawn_agent/, "ask 档仍要冻结，两档必须都在");
});
