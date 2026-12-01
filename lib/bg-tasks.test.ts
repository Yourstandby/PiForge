import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BG_TASKS_DIR_NAME,
  isValidBgTaskId,
  listBgTasks,
  readBgTaskLogTail,
} from "./bg-tasks.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-"));
  const tasksDir = join(dir, BG_TASKS_DIR_NAME);
  mkdirSync(tasksDir, { recursive: true });
  return {
    dir,
    tasksDir,
    meta(id: string, data: Record<string, unknown>, mtime?: number) {
      const file = join(tasksDir, `${id}.meta.json`);
      writeFileSync(file, JSON.stringify(data), "utf8");
      if (mtime) utimesSync(file, mtime / 1000, mtime / 1000);
    },
    log(id: string, text: string) {
      writeFileSync(join(tasksDir, `${id}.log`), text, "utf8");
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("missing .pi-tasks is an empty list, not an error", () => {
  const env = setup();
  env.cleanup();
  assert.deepEqual(listBgTasks(env.dir), []);
});

test("lists tasks newest first and normalizes the meta shape", () => {
  const env = setup();
  try {
    env.meta("1", {
      id: "1",
      state: "done",
      exit: 0,
      ms: 1200,
      attempts: 1,
      label: "git-status",
      mode: "ro",
      cmd: "git status --short",
      timeoutS: 120,
    }, 1_000_000);
    env.meta("2", {
      id: "2",
      state: "running",
      attempts: 1,
      label: "build",
      mode: "rw",
      cmd: "npm run build",
      timeoutS: 300,
    }, 2_000_000);
    const tasks = listBgTasks(env.dir);
    assert.deepEqual(tasks.map((task) => task.id), ["2", "1"]);
    assert.equal(tasks[0]?.mode, "rw");
    assert.equal(tasks[0]?.ms, null);
    assert.equal(tasks[1]?.exit, 0);
    assert.equal(tasks[1]?.logRel, `.pi-tasks/1.log`);
    assert.ok(tasks[1]?.logPath.endsWith("1.log"));
  } finally {
    env.cleanup();
  }
});

test("malformed or unknown meta files are skipped, not thrown", () => {
  const env = setup();
  try {
    env.meta("1", { id: "1", state: "mystery" });
    env.meta("2", { state: "done" });
    writeFileSync(join(env.tasksDir, "3.meta.json"), "{ not json", "utf8");
    env.meta("../escape", { id: "../escape", state: "done" });
    assert.deepEqual(listBgTasks(env.dir), []);
  } finally {
    env.cleanup();
  }
});

test("log tail returns the last N lines and flags truncation", () => {
  const env = setup();
  try {
    env.log("1", Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"));
    const tail = readBgTaskLogTail(env.dir, "1", 5);
    assert.ok(tail);
    assert.equal(tail.text.split("\n").length, 5);
    assert.match(tail.text, /line 100$/);
    assert.equal(tail.truncated, true);
    assert.equal(tail.logRel, ".pi-tasks/1.log");
    assert.equal(readBgTaskLogTail(env.dir, "1", 500)?.truncated, false);
  } finally {
    env.cleanup();
  }
});

test("log tail: 空串、'/','..'、超 32 字符的 id 一律返回 null", () => {
  const env = setup();
  try {
    env.log("1", "hello");
    assert.equal(isValidBgTaskId(""), false);
    assert.equal(isValidBgTaskId("a/b"), false);
    assert.equal(isValidBgTaskId(".."), false);
    assert.equal(isValidBgTaskId("a".repeat(33)), false);
    assert.equal(readBgTaskLogTail(env.dir, ""), null);
    assert.equal(readBgTaskLogTail(env.dir, "/"), null);
    assert.equal(readBgTaskLogTail(env.dir, "a/b"), null);
    assert.equal(readBgTaskLogTail(env.dir, ".."), null);
    assert.equal(readBgTaskLogTail(env.dir, "a".repeat(33)), null);
  } finally {
    env.cleanup();
  }
});

test("log tail: 行数恰好等于 tailLines 时不算截断", () => {
  const env = setup();
  try {
    env.log("1", Array.from({ length: 5 }, (_, i) => `l${i + 1}`).join("\n"));
    const tail = readBgTaskLogTail(env.dir, "1", 5);
    assert.ok(tail);
    assert.equal(tail.text, "l1\nl2\nl3\nl4\nl5");
    assert.equal(tail.truncated, false);
  } finally {
    env.cleanup();
  }
});

test("listBgTasks: id 带 '/'、超长、为空或 state 未知的 meta 被过滤，合法项保留", () => {
  const env = setup();
  try {
    env.meta("bad1", { id: "a/b", state: "done" }, 5_000_000);
    env.meta("bad2", { id: "z".repeat(33), state: "done" }, 6_000_000);
    env.meta("bad3", { id: "", state: "done" }, 7_000_000);
    env.meta("bad4", { id: "4", state: "paused" }, 8_000_000);
    env.meta("700", { id: "700", state: "done" }, 3_000_000);
    env.meta("800", { id: "800", state: "failed" }, 4_000_000);
    const tasks = listBgTasks(env.dir);
    assert.deepEqual(tasks.map((task) => task.id), ["800", "700"]);
    assert.equal(tasks[0]?.state, "failed");
    assert.equal(tasks[1]?.state, "done");
  } finally {
    env.cleanup();
  }
});

test("log tail refuses path traversal and missing ids", () => {
  const env = setup();
  try {
    env.log("1", "hello");
    assert.equal(isValidBgTaskId("1"), true);
    assert.equal(isValidBgTaskId("../1"), false);
    assert.equal(readBgTaskLogTail(env.dir, "../1"), null);
    assert.equal(readBgTaskLogTail(env.dir, "nope"), null);
  } finally {
    env.cleanup();
  }
});

test("log tail: 行数超过 tailLines 时只保留最后 N 行并标记 truncated", () => {
  const env = setup();
  try {
    env.log("1", Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join("\n"));
    const tail = readBgTaskLogTail(env.dir, "1", 3);
    assert.ok(tail);
    assert.equal(tail.text, "l8\nl9\nl10");
    assert.equal(tail.truncated, true);
    assert.equal(tail.logRel, `${BG_TASKS_DIR_NAME}/1.log`);
  } finally {
    env.cleanup();
  }
});

test("log tail: 行数未超过 tailLines 时全量返回且 truncated 为 false", () => {
  const env = setup();
  try {
    env.log("1", "a\nb\nc");
    const tail = readBgTaskLogTail(env.dir, "1", 10);
    assert.ok(tail);
    assert.equal(tail.text, "a\nb\nc");
    assert.equal(tail.truncated, false);
  } finally {
    env.cleanup();
  }
});

test("log tail: 非法 id 一律返回 null", () => {
  const env = setup();
  try {
    env.log("1", "hello");
    for (const bad of ["/x", "..", "", "z".repeat(40)]) {
      assert.equal(isValidBgTaskId(bad), false);
      assert.equal(readBgTaskLogTail(env.dir, bad), null);
    }
  } finally {
    env.cleanup();
  }
});
