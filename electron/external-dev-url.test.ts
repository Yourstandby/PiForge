import test from "node:test";
import assert from "node:assert/strict";
import { parseExternalDevUrl } from "./external-dev-url.ts";

test("PIFORGE_DEV_URL：接受本地 next dev 的 http 地址", () => {
  const parsed = parseExternalDevUrl("http://127.0.0.1:30141");
  assert.equal(parsed?.origin, "http://127.0.0.1:30141");
  assert.equal(parsed?.url.port, "30141");
});

test("PIFORGE_DEV_URL：localhost 与 https 都认，origin 归一化", () => {
  assert.equal(parseExternalDevUrl("http://localhost:8080/")?.origin, "http://localhost:8080");
  assert.equal(parseExternalDevUrl("  https://dev.local:7443/  ")?.origin, "https://dev.local:7443");
});

test("PIFORGE_DEV_URL：路径与查询串被忽略（窗口路径由 PiForge 自己拼）", () => {
  assert.equal(parseExternalDevUrl("http://127.0.0.1:30141/?cwd=/tmp&x=1")?.origin, "http://127.0.0.1:30141");
});

test("PIFORGE_DEV_URL：拒绝空值与非法值", () => {
  assert.equal(parseExternalDevUrl(undefined), null);
  assert.equal(parseExternalDevUrl(null), null);
  assert.equal(parseExternalDevUrl("   "), null);
  assert.equal(parseExternalDevUrl("127.0.0.1:30141"), null);
  assert.equal(parseExternalDevUrl("about:blank"), null);
});

test("PIFORGE_DEV_URL：拒绝 file: / piforge: 等非 http 协议（否则导航白名单失效）", () => {
  assert.equal(parseExternalDevUrl("file:///C:/Windows/System32/drivers/etc/hosts"), null);
  assert.equal(parseExternalDevUrl("piforge://app/"), null);
  assert.equal(parseExternalDevUrl("javascript:alert(1)"), null);
});
