import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  commitLogWrite,
  createLogRotationState,
  reserveLogSpace,
  rotateLog,
  sizeOf,
} from "./log-rotate.ts";

function withTempFile(run: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "piforge-log-"));
  try {
    run(join(dir, "main.log"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("轮转：main.log → .1 → .2，最老的丢掉", () => {
  withTempFile((file) => {
    writeFileSync(file + ".1", "one", "utf8");
    writeFileSync(file + ".2", "two", "utf8");
    writeFileSync(file, "current", "utf8");

    assert.equal(rotateLog(file, 2), true);
    assert.equal(readFileSync(file + ".1", "utf8"), "current");
    assert.equal(readFileSync(file + ".2", "utf8"), "one");
    assert.equal(sizeOf(file), 0, "轮转后当前文件应当不存在");
  });
});

test("轮转：文件不存在时什么都不做", () => {
  withTempFile((file) => {
    assert.equal(rotateLog(file), false);
    assert.equal(sizeOf(file), 0);
  });
});

test("记账：超过上限才轮转，轮转后账本归零再继续涨", () => {
  withTempFile((file) => {
    writeFileSync(file, "x".repeat(100), "utf8");
    const state = createLogRotationState();

    assert.equal(reserveLogSpace(state, file, 10, { maxBytes: 200 }), false);
    commitLogWrite(state, 10);
    assert.equal(state.bytes, 110);

    assert.equal(reserveLogSpace(state, file, 100, { maxBytes: 200 }), true);
    assert.equal(state.bytes, 0);
    assert.equal(sizeOf(file + ".1"), 100);

    commitLogWrite(state, 100);
    assert.equal(state.bytes, 100);
  });
});

test("记账：单行超过上限也不会把已有归档毁掉，且只轮转一次", () => {
  withTempFile((file) => {
    writeFileSync(file, "y".repeat(50), "utf8");
    const state = createLogRotationState();
    reserveLogSpace(state, file, 10_000, { maxBytes: 60 });
    assert.equal(sizeOf(file + ".1"), 50);
    assert.equal(state.bytes, 0);
  });
});
