import test from "node:test";
import assert from "node:assert/strict";
import {
  FABRIC_PROTOCOL_MAX,
  FABRIC_PROTOCOL_MIN,
  FABRIC_PROTOCOL_VERSION,
  checkProtocolVersion,
} from "./fabric.ts";

test("本机协议版本落在自己声明的区间内", () => {
  assert.ok(FABRIC_PROTOCOL_VERSION >= FABRIC_PROTOCOL_MIN);
  assert.ok(FABRIC_PROTOCOL_VERSION <= FABRIC_PROTOCOL_MAX);
});

test("同版本握手通过，回带解析后的数字", () => {
  const result = checkProtocolVersion(FABRIC_PROTOCOL_VERSION);
  assert.deepEqual(result, { ok: true, version: FABRIC_PROTOCOL_VERSION });
});

test("版本越界/缺失一律拒绝，且原因里带得上版本号（能直接进日志）", () => {
  const tooNew = checkProtocolVersion(FABRIC_PROTOCOL_MAX + 1);
  assert.equal(tooNew.ok, false);
  assert.match(tooNew.ok === false ? tooNew.reason : "", new RegExp(`v${FABRIC_PROTOCOL_MAX + 1}`));

  const tooOld = checkProtocolVersion(FABRIC_PROTOCOL_MIN - 1);
  assert.equal(tooOld.ok, false);
  assert.match(tooOld.ok === false ? tooOld.reason : "", new RegExp(`v${FABRIC_PROTOCOL_MIN}`));

  for (const bad of [undefined, null, "", "abc", 0, -1, 1.5]) {
    const result = checkProtocolVersion(bad);
    assert.equal(result.ok, false, `${String(bad)} 不该被接受`);
  }
});

test("字符串形式的版本号也能解析（JSON 里被写成字符串是常见的）", () => {
  assert.deepEqual(checkProtocolVersion(String(FABRIC_PROTOCOL_VERSION)), {
    ok: true,
    version: FABRIC_PROTOCOL_VERSION,
  });
});
