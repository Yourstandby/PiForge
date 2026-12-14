import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { commitAndPush, hasChanges } from "./git-push.ts";

test("空提交信息直接拒绝，不碰 git", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-push-"));
  try {
    const result = await commitAndPush({ cwd: dir, message: "   " });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "提交信息不能为空");
    assert.deepEqual(result.steps, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("非 git 目录里 hasChanges 为 false（不抛错）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-push-"));
  try {
    assert.equal(await hasChanges(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
