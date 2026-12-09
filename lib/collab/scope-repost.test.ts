import test from "node:test";
import assert from "node:assert/strict";
import { scopeRepostFiles, scopeRepostText } from "./scope-repost.ts";

test("重发正文就是手打的那条形状：@席位 + 独占一行的改动范围", () => {
  assert.equal(
    scopeRepostText({ seat: "Coder", task: "改计量口径", files: ["components/a.tsx", "lib/b.ts"] }),
    "@Coder 改计量口径\n改动范围：components/a.tsx、lib/b.ts",
  );
});

test("任务里的换行被压平：范围行必须独占一行，否则会被当成任务的一部分吞掉", () => {
  assert.equal(
    scopeRepostText({ seat: "QA", task: "跑回归\n再补一条用例", files: ["lib/a.ts"] }),
    "@QA 跑回归 再补一条用例\n改动范围：lib/a.ts",
  );
});

test("没有候选文件时只发正文：让机器猜一个范围比让人补一句更危险", () => {
  assert.equal(scopeRepostText({ seat: "Ops", task: "改依赖" }), "@Ops 改依赖");
  assert.equal(scopeRepostText({ seat: "Ops", task: "改依赖" }, []), "@Ops 改依赖");
});

test("候选范围跨席位去重且保序（Host 已按相关度排过，别重排）", () => {
  const rows = [
    { seat: "Coder", task: "a", files: ["lib/b.ts", "lib/a.ts"] },
    { seat: "QA", task: "b", files: ["lib/a.ts", " components/Card.tsx "] },
  ];
  assert.deepEqual(scopeRepostFiles(rows), ["lib/b.ts", "lib/a.ts", "components/Card.tsx"]);
  assert.equal(scopeRepostFiles([]).length, 0);
  assert.equal(scopeRepostFiles([{ seat: "Coder", task: "a" }]).length, 0);
});

test("空文件名/重复文件名不会漏进范围行", () => {
  assert.equal(
    scopeRepostText({ seat: "Coder", task: "改", files: ["lib/a.ts", "lib/a.ts", "  "] }),
    "@Coder 改\n改动范围：lib/a.ts",
  );
});
