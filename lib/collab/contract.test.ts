import assert from "node:assert/strict";
import test from "node:test";
import type { BoardAssignment } from "../../contract/domains/board.ts";
import {
  checkAssignContract,
  describeViolations,
  normalizeAssignPath,
  parallelSafety,
} from "./contract.ts";

const a = (seat: string, files?: string[]): BoardAssignment => ({ seat, task: "do", ...(files ? { files } : {}) });

test("路径不相交：可以派", () => {
  assert.deepEqual(checkAssignContract([a("Coder", ["lib/x.ts"]), a("UI", ["app/page.tsx"])]), []);
});

test("两个席位声明同一文件 → file-overlap，文案指出双方", () => {
  const [violation] = checkAssignContract([a("Coder", ["lib/x.ts"]), a("UI", ["lib/x.ts"])]);
  assert.equal(violation!.code, "file-overlap");
  assert.match(violation!.message, /lib\/x\.ts 被 Coder 与 UI 同时认领/);
});

test("./ 前缀与反斜杠归一后视为同一个文件", () => {
  const violations = checkAssignContract([a("Coder", ["./lib/x.ts"]), a("UI", ["lib\\x.ts"])]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.code, "file-overlap");
});

test("同一席位重复声明同一个文件不算冲突", () => {
  assert.deepEqual(checkAssignContract([a("Coder", ["lib/x.ts", "./lib/x.ts"])]), []);
});

test("绝对路径 / 跳出仓库 / 目录声明都拒", () => {
  const codes = checkAssignContract([
    a("Coder", ["/abs/x.ts"]),
    a("UI", ["../escape.ts"]),
    a("QA", ["lib/"]),
  ]).map((item) => item.code);
  assert.deepEqual(codes, ["bad-path", "bad-path", "bad-path"]);
});

test("一次报完所有违规，不是遇错即停", () => {
  const violations = checkAssignContract([
    a("Coder", ["lib/x.ts"]),
    a("UI", ["lib/x.ts"]),
    a("QA", ["lib/y.ts"]),
    a("Ops", ["lib/y.ts"]),
    a("Coder"),
  ]);
  assert.equal(violations.filter((item) => item.code === "file-overlap").length, 2);
  assert.equal(violations.filter((item) => item.code === "duplicate-seat").length, 1);
});

test("不校验文件是否存在：新建模块的派活必须放过", () => {
  assert.deepEqual(checkAssignContract([a("Coder", ["lib/brand-new/module.ts"])]), []);
});

test("parallelSafety：没声明文件的席位让并行安全性悬空", () => {
  assert.deepEqual(parallelSafety([a("Coder", ["lib/x.ts"]), a("UI", ["app/a.tsx"])]), {
    safe: true,
    unknownSeats: [],
  });
  assert.deepEqual(parallelSafety([a("Coder", ["lib/x.ts"]), a("UI")]), {
    safe: false,
    unknownSeats: ["UI"],
  });
  assert.equal(parallelSafety([a("Coder", ["lib/x.ts"]), a("UI", ["lib/x.ts"])]).safe, false);
});

test("normalizeAssignPath 与租约同一套归一化", () => {
  assert.equal(normalizeAssignPath("./lib\\x.ts"), "lib/x.ts");
});

test("摘要一行读完", () => {
  const text = describeViolations(checkAssignContract([a("Coder", ["lib/x.ts"]), a("UI", ["lib/x.ts"])]));
  assert.equal(text.split("；").length, 1);
  assert.match(text, /同时认领/);
});
