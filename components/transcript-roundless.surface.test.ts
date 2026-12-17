/**
 * 结构护栏：历史窗口从半轮开始时不能把整屏滤成空白。
 *
 * 踩过的坑（2026-12-17）：超长单轮的最后 220 条 entry 里没有 user 消息，
 * roundKey 全是 -1，cbb31920 的过滤条件把所有 assistant 轮都 return null，
 * 打开会话是一整块空白。这里钉死无轮次时必须退回按消息自身内容判断。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("roundKey < 0 时按消息正文兜底，不再按轮次归属跳过", () => {
  const src = readFileSync(join(process.cwd(), "components/Transcript.tsx"), "utf8");
  assert.ok(/const hasBody =\s*roundKey < 0/.test(src), "hasBody 必须有无轮次分支");
  assert.ok(
    /roundKey < 0[\s\S]{0,200}block\.kind === "text"/.test(src),
    "无轮次时文字块也要算正文，否则 assistant 全被跳过",
  );
  assert.ok(
    /roundKey < 0[\s\S]{0,200}block\.kind === "image"/.test(src),
    "无轮次时图片块也要算正文",
  );
  assert.ok(
    /isLastOfRound \|\|[\s\S]{0,80}isRoundFinalText \|\|/.test(src),
    "有轮次时仍保留末条/最终文字的收紧判断",
  );
});

test("首屏 light 尾巴窗口要求带上最近一条 user 消息", () => {
  const src = readFileSync(join(process.cwd(), "app/api/sessions/[id]/route.ts"), "utf8");
  assert.ok(
    /getSessionEntriesTailAsync\(filePath, \{ maxEntries: 220, alignToUser: true \}\)/.test(src),
    "light 路径必须 alignToUser，窗口不能从半轮开始",
  );
});
