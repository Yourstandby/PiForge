import test from "node:test";
import assert from "node:assert/strict";
import { readCachedGitSync, writeCachedGitSync } from "./repo-sync-cache.ts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

test("repo sync cache round-trips by cwd", () => {
  const storage = memoryStorage();
  const snap = { branch: "local/t3-design", origin: "https://github.com/a/b", ahead: 2 };
  writeCachedGitSync("/repo/a", snap, storage);
  assert.deepEqual(readCachedGitSync("/repo/a", storage), snap);
  assert.equal(readCachedGitSync("/repo/b", storage), null);
});

test("repo sync cache ignores corrupt or missing cwd values", () => {
  const storage = memoryStorage();
  storage.setItem("piforge:repo-sync:/repo/a", "{oops");
  assert.equal(readCachedGitSync("/repo/a", storage), null);
  assert.equal(readCachedGitSync(null, storage), null);
  assert.equal(readCachedGitSync("/repo/a", null), null);
  assert.equal(readCachedGitSync("/repo/b", { getItem: () => { throw new Error("denied"); }, setItem: () => {} }), null);
});
