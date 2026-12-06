import assert from "node:assert/strict";
import test from "node:test";
import { desktopRuntimeTools } from "./desktop-runtime-tools.ts";

/**
 * 黑板工具必须在声明集里。
 *
 * 背景：applyAgentMode 用 setActiveToolsByName 把 active 集合整体换成
 * desktopRuntimeTools 的结果，扩展上的 defaultActive 在这里不起作用。
 * 一旦名单里没有 board，主 Agent 收到「用 board post 回一条 answer」的派发指令
 * 时其实没有这个工具 —— 回答只留在自己的 transcript 里，协作面板永远空白。
 */
const REGISTERED = [
  { name: "read", description: "" },
  { name: "bash", description: "" },
  { name: "board", description: "" },
];

test("board 注册后一定出现在声明集里", () => {
  for (const preset of ["default", "full"] as const) {
    const tools = desktopRuntimeTools("full", preset, false, REGISTERED);
    assert.ok(tools.includes("board"), preset + " 预设缺少 board");
  }
});

test("没有注册就不声明（没装就是没装，不制造工具不存在的假名字）", () => {
  const tools = desktopRuntimeTools("full", "default", false, [{ name: "read", description: "" }]);
  assert.equal(tools.includes("board"), false);
});

test("preset=none 依然什么都不声明", () => {
  assert.deepEqual(desktopRuntimeTools("full", "none", false, REGISTERED), []);
});
