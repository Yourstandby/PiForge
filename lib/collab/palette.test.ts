import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { avatarForId } from "./model.ts";
import { speakerStyle } from "./palette.ts";

/* 「墨彩手稿」配色层的第一道守卫：色值只能有一个来源（头像立绘的主色），
   而且两条流水（左栏 CollabStream / 右栏 TaskThread）的每一行都必须挂上它 ——
   漏挂的行会静默回落到 --accent，界面上就是「这个人突然变成默认蓝」。 */

test("发言人色与头像立绘取同一个值", () => {
  for (const id of ["claude-1", "worker-a", "fleet-7", "user", ""]) {
    const style = speakerStyle(id) as Record<string, string>;
    assert.equal(style["--pf-hue"], avatarForId(id).hue, id);
  }
});

test("同一个 id 永远同一个色（刷新、换栏位都不跳色）", () => {
  assert.deepEqual(speakerStyle("fleet-7"), speakerStyle("fleet-7"));
  assert.notDeepEqual(speakerStyle("fleet-7"), speakerStyle("fleet-8"));
});

test("两条流水的每个 .msg 都挂了发言人色", () => {
  for (const file of ["components/collab/CollabStream.tsx", "components/collab/TaskThread.tsx"]) {
    const src = readFileSync(file, "utf8");
    const sites = (src.match(/className="msg"/g) ?? []).length;
    const wired = (src.match(/speakerStyle\(/g) ?? []).length;
    assert.ok(sites > 0, file + " 里没有 .msg");
    assert.ok(wired >= sites, file + " 有 " + sites + " 处 .msg，只挂了 " + wired + " 处发言人色");
  }
});
