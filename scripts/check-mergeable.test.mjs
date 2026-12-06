import test from "node:test";
import assert from "node:assert/strict";
import { parseConflictOutput } from "./check-mergeable.mjs";

test("parseConflictOutput: 第一行 tree oid 不算文件", () => {
  const stdout = [
    "4d8355b304c484a19a1a996c204f573d4f608e92",
    "agent-host/server.ts",
    "contract/methods.ts",
    "",
  ].join("\n");
  assert.deepEqual(parseConflictOutput(stdout), ["agent-host/server.ts", "contract/methods.ts"]);
});

test("parseConflictOutput: 提示行之后的噪音不算文件", () => {
  const stdout = [
    "1111111111111111111111111111111111111111",
    "lib/a.ts",
    "Auto-merging lib/a.ts",
    "CONFLICT (content): Merge conflict in lib/a.ts",
  ].join("\n");
  assert.deepEqual(parseConflictOutput(stdout), ["lib/a.ts"]);
});

test("parseConflictOutput: 空输入不炸", () => {
  assert.deepEqual(parseConflictOutput(""), []);
  assert.deepEqual(parseConflictOutput(undefined), []);
});
