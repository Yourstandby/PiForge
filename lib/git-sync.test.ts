import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyPath, remoteWebUrl, sumNumstat, sumNumstatByKind } from "./git-sync.ts";

test("remote 转成网页地址；非 GitHub 返回 null", () => {
  assert.equal(remoteWebUrl("git@github.com:Yourstandby/PiForge.git"), "https://github.com/Yourstandby/PiForge");
  assert.equal(remoteWebUrl("https://github.com/o/r.git"), "https://github.com/o/r");
  assert.equal(remoteWebUrl("git@gitlab.com:o/r.git"), null);
  assert.equal(remoteWebUrl(null), null);
});

test("分类：测试文件 / 生成物 / 其余算代码", () => {
  assert.equal(classifyPath("components/Transcript.tsx"), "code");
  assert.equal(classifyPath("lib/a.test.ts"), "test");
  assert.equal(classifyPath("src/__tests__/a.tsx"), "test");
  assert.equal(classifyPath("dist/bundle.js"), "generated");
  assert.equal(classifyPath("pnpm-lock.yaml"), "generated");
  assert.equal(classifyPath("assets/app.min.js"), "generated");
});

test("分类汇总：三段相加等于总计", () => {
  const stdout = [
    "100\t5\tsrc/a.ts",
    "200\t6\tsrc/a.test.ts",
    "7\t1\tdist/a.js",
  ].join("\n") + "\n";
  const groups = sumNumstatByKind(stdout);
  assert.deepEqual(groups.code, { insertions: 100, deletions: 5 });
  assert.deepEqual(groups.test, { insertions: 200, deletions: 6 });
  assert.deepEqual(groups.generated, { insertions: 7, deletions: 1 });
  assert.deepEqual(groups.total, { insertions: 307, deletions: 12 });
});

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
