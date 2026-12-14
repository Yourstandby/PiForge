import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  forgetSessionLeaf,
  lastEntryIdOf,
  rememberSessionLeaf,
  storedSessionLeaf,
} from "./session-leaf-store.ts";

test("stored leaf only applies while the file's last entry is unchanged", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "leaf-store-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const entries = [{ id: "e1" }, { id: "e2" }];
    rememberSessionLeaf("s1", "e1", lastEntryIdOf(entries));
    assert.deepEqual(storedSessionLeaf("s1", "e2"), { leafId: "e1" });
    // 追加新 entry 后覆盖失效，避免把新对话也藏掉。
    assert.equal(storedSessionLeaf("s1", "e3"), undefined);
    // null = 回到根，必须和「无记录」区分开。
    rememberSessionLeaf("s1", null, "e2");
    assert.deepEqual(storedSessionLeaf("s1", "e2"), { leafId: null });
    forgetSessionLeaf("s1");
    assert.equal(storedSessionLeaf("s1", "e2"), undefined);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
