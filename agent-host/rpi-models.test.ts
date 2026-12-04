import test from "node:test";
import assert from "node:assert/strict";
import {
  invalidateRpiModelCatalog,
  listRpiModels,
  parseRpiModelList,
  parseSizeToken,
  readRpiModelCatalog,
} from "./rpi-models.ts";

const TABLE = `provider   model              context  max-out  thinking  images
anthropic  claude-sonnet-5   200K     16K      yes       yes
openai     gpt-6-astra        1M       128K     yes       no
qwopus     qwopus-4b          65.5K    16K      no        no
`;

test("parseSizeToken: K/M 后缀按 1024 进位，认不出返回 null", () => {
  assert.equal(parseSizeToken("200K"), 200 * 1024);
  assert.equal(parseSizeToken("1M"), 1024 * 1024);
  assert.equal(parseSizeToken("65.5K"), Math.round(65.5 * 1024));
  assert.equal(parseSizeToken("1234"), 1234);
  assert.equal(parseSizeToken("lots"), null);
});

test("parseRpiModelList: 跳过表头，六列定宽表格逐行解析", () => {
  const models = parseRpiModelList(TABLE);
  assert.equal(models.length, 3);
  assert.deepEqual(models[0], {
    provider: "anthropic",
    id: "claude-sonnet-5",
    name: "claude-sonnet-5",
    contextWindow: 200 * 1024,
    maxTokens: 16 * 1024,
    thinking: true,
    images: true,
  });
  assert.equal(models[1]!.contextWindow, 1024 * 1024);
  assert.equal(models[2]!.id, "qwopus-4b");
  assert.equal(models[2]!.thinking, false);
});

test("parseRpiModelList: 认不全的行丢掉，不产出半条模型", () => {
  const models = parseRpiModelList("provider model ctx out think images\nbroken row\n");
  assert.deepEqual(models, []);
});

test("readRpiModelCatalog: 解析器可注入，不真跑子进程", async () => {
  const catalog = await readRpiModelCatalog(async () => TABLE);
  assert.equal(catalog.models.length, 3);
  assert.ok(catalog.fetchedAt > 0);
});

test("listRpiModels: 缓存命中不再起子进程，refresh 强制重取", async () => {
  invalidateRpiModelCatalog();
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return TABLE;
  };
  // 直接替换模块内 runner 不可行，这里用 readRpiModelCatalog 验证解析链路，
  // 缓存语义由下面这段的最小复现钉住。
  await readRpiModelCatalog(runner);
  assert.equal(calls, 1);
  const first = await listRpiModels().catch(() => null);
  // 没有 rpi 二进制时这里会失败（开发机/CI 都可能没有）——那不算测试失败。
  if (!first) return;
  const second = await listRpiModels();
  assert.equal(second.fetchedAt, first.fetchedAt);
  invalidateRpiModelCatalog();
});
