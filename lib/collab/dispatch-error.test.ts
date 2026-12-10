import test from "node:test";
import assert from "node:assert/strict";
import { humanizeDispatchError } from "./dispatch.ts";

/**
 * 派发报错必须说人话的守卫。
 *
 * 面板上曾经直接铺 `agent.command timed out after 15000ms (HTTP 503)`，
 * 人看了只知道"出错了"，既不知道该等还是该点哪里，也看不出是不是自己操作错了。
 */

test("超时与 5xx：给一句能行动的说明，并保留原文供排查", () => {
  const out = humanizeDispatchError("agent.command timed out after 15000ms (HTTP 503)");
  assert.match(out.text, /没有响应/);
  assert.ok(!out.text.includes("HTTP 503"), "原始状态码不该出现在正文里");
  assert.ok(out.raw && out.raw.includes("HTTP 503"), "原文要留着，排查时用得上");
});

test("未授权：直接说下一步做什么", () => {
  assert.match(humanizeDispatchError("NEEDS_TRUST").text, /单 Agent/);
});

test("连不上 Host：点名是主进程没起来", () => {
  assert.match(humanizeDispatchError("TypeError: fetch failed").text, /Host/);
});

/**
 * 舰队满：原话是英文 + 一句「自己停一个」。面板上曾经把同一句连刷五条，
 * 人只看到五条一模一样的报错，既不知道槽位是哪个，也不知道下一步是停 Agent。
 */
test("舰队满：给一句中文 + 下一步，槽位数取自原文", () => {
  const out = humanizeDispatchError("Fleet is full (limit 8): stop an agent before spawning another.");
  assert.match(out.text, /舰队槽位满了/);
  assert.match(out.text, /8 个/);
  assert.match(out.text, /停掉一个/);
  assert.ok(!out.text.includes("Fleet is full"), "英文原话不该出现在正文里");
  assert.ok(out.raw?.includes("Fleet is full"), "原文要留着，排查时用得上");
});

test("认不出来的错误原样给出，但不留 raw（避免把同一个串印两遍）", () => {
  const out = humanizeDispatchError("something odd");
  assert.equal(out.text, "something odd");
  assert.equal(out.raw, null);
});
