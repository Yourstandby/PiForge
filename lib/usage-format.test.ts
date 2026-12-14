import test from "node:test";
import assert from "node:assert/strict";
import { compactCount } from "./usage-format.ts";

test("compactCount keeps two decimals below 10 units and rounds above", () => {
  assert.equal(compactCount(0), "0");
  assert.equal(compactCount(579_000), "579K");
  assert.equal(compactCount(9_400_000), "9.40M");
  assert.equal(compactCount(25_100_000), "25M");
  assert.equal(compactCount(4_960_000_000), "4.96B");
});
