import assert from "node:assert/strict";
import { test } from "node:test";

import { joinCommitted, parseNameStatus, parseNumstatMap } from "./git-committed.ts";

test("name-status：普通行取路径，重命名取新路径", () => {
  const stdout = ["M\tsrc/a.ts", "A\tdocs/new.md", "R100\told/b.ts\tnew/b.ts", "D\tgone.ts"].join("\n");
  assert.deepEqual(parseNameStatus(stdout), [
    { path: "src/a.ts", status: "M" },
    { path: "docs/new.md", status: "A" },
    { path: "new/b.ts", status: "R" },
    { path: "gone.ts", status: "D" },
  ]);
});

test("numstat：二进制不计行数但仍留条目", () => {
  const map = parseNumstatMap(["12\t3\tsrc/a.ts", "-\t-\tlogo.png"].join("\n"));
  assert.deepEqual(map.get("src/a.ts"), { insertions: 12, deletions: 3 });
  assert.deepEqual(map.get("logo.png"), { insertions: 0, deletions: 0 });
});

test("合并：没有 numstat 的文件补 0，不丢行", () => {
  const files = joinCommitted(
    [{ path: "a.ts", status: "M" }, { path: "b.png", status: "A" }],
    new Map([["a.ts", { insertions: 5, deletions: 1 }]]),
  );
  assert.deepEqual(files, [
    { path: "a.ts", status: "M", insertions: 5, deletions: 1 },
    { path: "b.png", status: "A", insertions: 0, deletions: 0 },
  ]);
});
