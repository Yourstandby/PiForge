import test from "node:test";
import assert from "node:assert/strict";
import { BG_TASK_TOOL_NAMES, desktopRuntimeTools } from "./desktop-runtime-tools.ts";
import type { ToolInfo } from "../lib/pi-types.ts";

/** 注册表里塞一批工具名，其余字段用占位值。 */
function registry(...names: string[]): ToolInfo[] {
  return names.map((name) => ({ name, description: "", exposure: "direct" } as ToolInfo));
}

test("bg_task / bg_status 注册后进入声明集合（codemode 可调用表由此而来）", () => {
  const names = desktopRuntimeTools("full", "default", true, registry("read", "bash", "edit", "write", "codemode", ...BG_TASK_TOOL_NAMES));
  for (const name of BG_TASK_TOOL_NAMES) assert.ok(names.includes(name), `${name} 应当被声明`);
  assert.ok(names.includes("codemode"));
});

test("扩展没注册（bgTaskEnabled 关闭）时不声明后台任务工具", () => {
  const names = desktopRuntimeTools("full", "default", true, registry("read", "bash", "edit", "write", "codemode"));
  for (const name of BG_TASK_TOOL_NAMES) assert.ok(!names.includes(name), `${name} 不该凭空出现`);
});

test("preset none 时一律不声明，后台任务也不例外", () => {
  const names = desktopRuntimeTools("full", "none", true, registry("read", "bash", ...BG_TASK_TOOL_NAMES));
  assert.deepEqual(names, []);
});
