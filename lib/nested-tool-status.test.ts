import assert from "node:assert/strict";
import test from "node:test";
import { resolveNestedToolStatus } from "./nested-tool-status.ts";

test("漏了 end 事件的残留 running 不会盖掉落盘状态", () => {
  // 复现：父工具结果已经落盘（子调用 ok），实时流里还留着 running（重连后 end 丢失），
  // 这一行就永远显示「执行中」。
  assert.equal(resolveNestedToolStatus("ok", "running"), "ok");
  assert.equal(resolveNestedToolStatus("error", "running"), "error");
  assert.equal(resolveNestedToolStatus("unfinished", "running"), "unfinished");
});

test("实时流的结算状态可以覆盖落盘的 unfinished", () => {
  assert.equal(resolveNestedToolStatus("unfinished", "ok"), "ok");
  assert.equal(resolveNestedToolStatus("unfinished", "error"), "error");
});

test("没有实时记录时用落盘状态；状态一致时不变", () => {
  assert.equal(resolveNestedToolStatus("ok"), "ok");
  assert.equal(resolveNestedToolStatus("ok", "ok"), "ok");
});
