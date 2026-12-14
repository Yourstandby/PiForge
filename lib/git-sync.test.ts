import assert from "node:assert/strict";
import { test } from "node:test";

import { sumNumstat } from "./git-sync.ts";

test("numstat 求和：多文件累加，文件数按行数算", () => {
  const stdout = "12\t3\tsrc/a.ts\n0\t7\tsrc/b.ts\n";
  assert.deepEqual(sumNumstat(stdout), { insertions: 12, deletions: 10, files: 2 });
});

test("二进制文件的 - 不计行数，但仍算一个文件", () => {
  const stdout = "-\t-\tassets/logo.png\n4\t1\tx.ts\n";
  assert.deepEqual(sumNumstat(stdout), { insertions: 4, deletions: 1, files: 2 });
});

test("空输出是全零", () => {
  assert.deepEqual(sumNumstat(""), { insertions: 0, deletions: 0, files: 0 });
});
