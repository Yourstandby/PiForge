import assert from "node:assert/strict";
import test from "node:test";
import { desktopRuntimeTools } from "./desktop-runtime-tools.ts";

/**
 * board 与 tool_history_get 按需发现（方案 B）：不进声明集合，只以命名空间行
 * 出现在 codemode 段；脚本里 tools.board(...) 照常可调，文档走 api("board")。
 */
const REGISTERED = [
  { name: "read", description: "" },
  { name: "bash", description: "" },
  { name: "board", description: "" },
];

test("board 注册后也不进声明集合（按需发现）", () => {
  for (const preset of ["default", "full"] as const) {
    const tools = desktopRuntimeTools("full", preset, false, REGISTERED);
    assert.equal(tools.includes("board"), false, preset + " 预设不应声明 board");
  }
  const activated = desktopRuntimeTools("full", "default", false, REGISTERED, ["board"]);
  assert.equal(activated.includes("board"), false, "tool_search 激活后也不再声明");
});

test("没有注册就不声明（没装就是没装，不制造工具不存在的假名字）", () => {
  const tools = desktopRuntimeTools("full", "default", false, [{ name: "read", description: "" }]);
  assert.equal(tools.includes("board"), false);
});

test("preset=none 依然什么都不声明", () => {
  assert.deepEqual(desktopRuntimeTools("full", "none", false, REGISTERED), []);
});
