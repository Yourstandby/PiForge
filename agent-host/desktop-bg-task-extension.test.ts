import test from "node:test";
import assert from "node:assert/strict";
import { desktopBgTaskInlineExtension } from "./desktop-bg-task-extension.ts";
import type { ExtensionAPI } from "./sdk-adapter.ts";

/** 只实现 bg-task 用到的四个入口：registerTool / registerCommand / on / sendUserMessage。 */
function fakeApi() {
  const tools = new Map<string, unknown>();
  const commands = new Map<string, unknown>();
  const handlers: string[] = [];
  const pi = {
    registerTool: (tool: { name: string }) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string, command: unknown) => {
      commands.set(name, command);
    },
    on: (event: string) => {
      handlers.push(event);
    },
    sendUserMessage: () => {},
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, handlers };
}

test("registers bg_task / bg_status / /task into the host session", () => {
  const { pi, tools, commands, handlers } = fakeApi();
  const extension = desktopBgTaskInlineExtension() as {
    name: string;
    factory: (api: ExtensionAPI) => void;
  };
  assert.equal(extension.name, "desktop-bg-task");
  extension.factory(pi);
  assert.deepEqual([...tools.keys()].sort(), ["bg_status", "bg_task"]);
  assert.deepEqual([...commands.keys()], ["task"]);
  assert.deepEqual(handlers.sort(), ["session_shutdown", "session_start"]);
});

test("bgTaskEnabled=false removes the tools and the prompt entirely", () => {
  const { pi, tools, commands } = fakeApi();
  const disabled = desktopBgTaskInlineExtension({ enabled: () => false }) as {
    factory: (api: ExtensionAPI) => void;
  };
  disabled.factory(pi);
  assert.equal(tools.size, 0);
  assert.equal(commands.size, 0);
});
