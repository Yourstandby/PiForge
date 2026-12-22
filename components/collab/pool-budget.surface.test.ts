/**
 * 结构护栏：协作场的预算显示。
 *
 * 钉三件事：
 *   1. 板头印「场预算 已用/上限」，>=80% 用 data-pool-warn 标出；
 *   2. 席位预算徽标 >=80% 用 data-warn 上警示色（沿用已有 node-caps 规则）；
 *   3. CSS 真有这两条规则 —— 属性写了没样式等于没提示。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const board = read("components/collab/CollabBoard.tsx");
const css = read("app/collab-design.css");

test("板头印场预算，80% 起标警示", () => {
  assert.match(board, /view\.pool\s*&&/);
  assert.match(board, /场预算/);
  assert.match(board, /data-pool-warn=/);
  assert.match(css, /\.board-meta\[data-pool-warn="true"\]/);
});

test("席位预算徽标 80% 起上警示色", () => {
  assert.match(board, /const budgetWarn =/);
  assert.match(board, /data-budget="true" data-warn=\{budgetWarn/);
  assert.match(css, /\.node-caps\[data-warn="true"\]/);
});
