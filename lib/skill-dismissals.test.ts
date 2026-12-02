import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  contentHashOf,
  emptyDismissals,
  isDismissable,
  isDismissed,
  parseDismissals,
  readDismissals,
  withDismissal,
  withoutDismissal,
  writeDismissals,
} from "./skill-dismissals.ts";

test("contentHashOf 稳定、16 位、随内容变化", () => {
  const a = contentHashOf("## 验证\n跑 verify");
  assert.equal(a, contentHashOf("## 验证\n跑 verify"));
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.notEqual(a, contentHashOf("## 验证\n跑别的"));
  assert.equal(contentHashOf(""), contentHashOf(""));
});

test("parseDismissals 容错：坏 JSON、缺 hash 的记录都丢弃", () => {
  assert.deepEqual(parseDismissals("{"), emptyDismissals());
  assert.deepEqual(parseDismissals(null), emptyDismissals());
  const state = parseDismissals(JSON.stringify({ skills: { a: { hash: "abc", at: 5 }, b: { at: 6 } } }));
  assert.deepEqual(Object.keys(state.skills), ["a"]);
  assert.equal(state.skills.a.hash, "abc");
});

test("withDismissal / withoutDismissal 是纯函数", () => {
  const base = emptyDismissals();
  const added = withDismissal(base, "w1", "abc", 7);
  assert.deepEqual(base.skills, {}, "原对象不能被改");
  assert.equal(added.skills.w1.hash, "abc");
  const removed = withoutDismissal(added, "w1");
  assert.equal(removed.skills.w1, undefined);
  assert.equal(added.skills.w1.hash, "abc", "入参不能被改");
  assert.equal(withoutDismissal(base, "nope"), base);
});

test("isDismissed 只认同 hash；内容变了自动失效", () => {
  const state = withDismissal(emptyDismissals(), "w1", "abc", 7);
  assert.equal(isDismissed(state, "w1", "abc"), true);
  assert.equal(isDismissed(state, "w1", "def"), false, "skill 改过 → 忽略失效");
  assert.equal(isDismissed(state, "w2", "abc"), false);
  assert.equal(isDismissed(state, "w1", ""), false);
});

test("isDismissable 只放行 dormant / suspect", () => {
  assert.equal(isDismissable("dormant"), true);
  assert.equal(isDismissable("suspect"), true);
  assert.equal(isDismissable("active"), false);
  assert.equal(isDismissable("stale"), false, "确定性错误不许忽略");
});

test("readDismissals / writeDismissals 往返，缺文件返回空", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-dismiss-"));
  assert.deepEqual(readDismissals(cwd), emptyDismissals());

  const state = withDismissal(emptyDismissals(), "w1-audit", "abc123", 99);
  writeDismissals(cwd, state);
  assert.deepEqual(readDismissals(cwd), state);
  assert.match(readFileSync(path.join(cwd, ".pi", "skill-dismissals.json"), "utf8"), /w1-audit/);
});
