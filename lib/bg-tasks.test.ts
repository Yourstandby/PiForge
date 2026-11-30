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
