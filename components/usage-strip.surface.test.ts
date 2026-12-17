/**
 * 结构护栏：输入框下那一行用量必须把「花了多少钱 / 烧了多少 token / 调了几次工具」
 * 同时摆出来，并且三者的显示条件互相独立。
 *
 * 为什么钉住：
 *   1. 只按 token 用量判断整行显隐 —— 没上报 usage 的会话（本地模型、自建网关）
 *      里工具明明调了几十次，却一个数字都看不到；
 *   2. token 数精确到个位（"Token 7215638"）在这一行读不动，必须缩写成 k/M；
 *   3. 金额与次数必须来自同一份 activity/sessionStats，不能各算一套口径。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const strip = readFileSync(join(process.cwd(), "components/UsageStrip.tsx"), "utf8");

test("工具次数单独参与显隐：零用量会话也要看得见", () => {
  assert.ok(
    strip.includes("activity?.toolCalls.total ?? 0"),
    "工具次数要直接取 activity.toolCalls.total",
  );
  assert.ok(
    /if \(!hasSessionData && !hasContext && !hasUpstream && toolTotal === 0\) return null;/.test(strip),
    "整行显隐必须把 toolTotal 算进去，否则只调了工具没报 usage 的会话整行消失",
  );
});

test("token 数按 k / M 缩写，且与协作底栏共用同一实现", () => {
  /* 缩写实现搬进 lib/collab/session-meters：两处各写一份就会显示两个数。 */
  const shared = readFileSync(join(process.cwd(), "lib/collab/session-meters.ts"), "utf8");
  assert.ok(shared.includes("1_000_000"), ">= 1M 走 M 档");
  assert.ok(shared.includes(">= 1000"), ">= 1000 走 k 档");
  assert.ok(
    strip.includes('import { compactTokens, quotaTextOf } from "@/lib/collab/session-meters"'),
    "用量条必须引用共享实现，不能本地再写一份",
  );
  assert.ok(
    strip.includes("{compactTokens(sessionTokens)}"),
    "会话 token 总数必须经 compactTokens 渲染",
  );
  const collab = readFileSync(join(process.cwd(), "components/collab/CollabUsageStrip.tsx"), "utf8");
  assert.ok(collab.includes("{compactTokens(meters.tokens)}"), "协作底栏同样走这一份实现");
});

test("会话 token 总数为四项之和，缺 total 字段也能算", () => {
  assert.ok(
    strip.includes("tks.input + tks.output + tks.cacheRead + tks.cacheWrite"),
    "缓存读写同样花钱，必须计入总数",
  );
  assert.ok(strip.includes("sessionStats?.tokens.total ?? 0"), "上游补了 total 时以它为兜底");
});

test("费用与 Token 走累计真账，与协作底栏同一个数", () => {
  /* 被 fork / compaction 淘汰的支线也是真花掉的钱：只算当前分支会显得少了一大截。 */
  assert.ok(
    strip.includes("const costUsd = ledgerCost ? (ledger?.costUsd ?? 0) : branchCostUsd;"),
    "有 ledger 时必须用累计金额",
  );
  assert.ok(
    strip.includes("const costCny = ledgerCost ? (ledger?.costCny ?? 0) : (sessionStats?.costCny ?? 0);"),
    "CNY 桶必须跟 USD 桶同源，不能拿分支的 CNY 补整场日志",
  );
  assert.ok(
    strip.includes("const sessionTokens = (ledger?.tokens ?? 0) > 0 ? ledger!.tokens : branchTokens;"),
    "Token 同理",
  );
  const chat = readFileSync(join(process.cwd(), "components/ChatSurface.tsx"), "utf8");
  assert.ok(
    chat.includes("agentsFrame?.usage.find((item) => item.sessionId === session?.id)"),
    "ledger 要来自 agents 帧的 usage（与协作底栏同源）",
  );
  assert.ok(
    chat.includes("costCny: ledger.costCny,") && chat.includes("tokensBreakdown: ledger.tokensBreakdown,"),
    "要传给用量条：含分币种桶与 token 分项，弹窗才能跟状态条同一个数",
  );
});

test("费用与 token、工具三处文案都渲染在同一行按钮里", () => {
  for (const key of ["usage.strip.cost", "usage.strip.tokens", "usage.strip.tools"]) {
    assert.ok(strip.includes(`t("${key}")`), `${key} 必须出现在用量条上`);
  }
  assert.ok(strip.includes("ref={costRef}"), "流式期间金额走 ref 直改文本，不 setState");
});
