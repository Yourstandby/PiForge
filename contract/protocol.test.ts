import test from "node:test";
import assert from "node:assert/strict";
import {
  PROTOCOL_VERSION,
  negotiateCapabilities,
  protocolMajor,
  protocolMajorsCompatible,
} from "./protocol.ts";

test("主版本相同即兼容，次版本差异不算断联", () => {
  assert.equal(protocolMajor(1.7), 1);
  assert.equal(protocolMajorsCompatible(1), true);
  assert.equal(protocolMajorsCompatible(1.9), true);
  assert.equal(protocolMajorsCompatible(2), false);
  assert.equal(protocolMajorsCompatible(Number.NaN), false);
  assert.equal(protocolMajorsCompatible(PROTOCOL_VERSION), true);
});

test("能力取交集，顺序跟随本端", () => {
  const local = ["a", "b", "c"];
  assert.deepEqual(negotiateCapabilities(["c", "a", "zzz"], local), ["a", "c"]);
  assert.deepEqual(negotiateCapabilities([], local), []);
  assert.deepEqual(negotiateCapabilities(undefined, local), []);
  assert.deepEqual(negotiateCapabilities([1, "b"] as unknown as string[], local), ["b"]);
});
