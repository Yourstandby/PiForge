import test from "node:test";
import assert from "node:assert/strict";
import { base64Bytes } from "./attachment-bytes.ts";

test("裸 base64（processImageFile 的真实形状）能解出字节", () => {
  const decoded = base64Bytes("aGVsbG8=", "image/png");
  assert.ok(decoded);
  assert.equal(new TextDecoder().decode(decoded.bytes), "hello");
  assert.equal(decoded.mimeType, "image/png");
});

test("带 data: 前缀的老输入也兼容，mimeType 从前缀取", () => {
  const decoded = base64Bytes("data:image/jpeg;base64,d29ybGQ=", "image/png");
  assert.ok(decoded);
  assert.equal(new TextDecoder().decode(decoded.bytes), "world");
  assert.equal(decoded.mimeType, "image/jpeg");
});

test("空串与非法 base64 返回 null（不抛）", () => {
  assert.equal(base64Bytes("", "image/png"), null);
  assert.equal(base64Bytes("!!!not-base64!!!", "image/png"), null);
});
