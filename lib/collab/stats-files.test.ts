import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "@contract/domains/board";
import type { SubagentView } from "@contract/domains/subagents";
import { buildView, fileRefs, isFileRef, touchedFiles } from "./model.ts";

/**
 * 右栏板头「N files」的守卫。
 *
 * 这一格以前数的是 refs 的**总条数**：派 3 个席位就凭空多 3 个"文件"
 * （assign: 锚点被当成文件），而子 Agent 真正改过的文件永远是 0 ——
 * 于是"派活之后右栏没反应"与"数字乱涨"同时成立。
 */

const NOW = 1_000_000;

function entry(seq: number, refs: string[], kind: BoardEntry["kind"] = "artifact"): BoardEntry {
  return { seq, at: seq, kind, text: "t", refs, author: { id: "a1", name: "A1", role: "subagent" } };
}

function subagent(overrides: Partial<SubagentView> & { id: string; name: string }): SubagentView {
  return {
    task: "改文件",
    parentSessionId: "s1",
    status: "running",
    startedAt: NOW - 60_000,
    endedAt: null,
    durationMs: 0,
    output: "",
    toolCalls: [],
    ...overrides,
  };
}

test("锚点不是文件：assign/recall/gate/序号 一概不算", () => {
  assert.equal(isFileRef("#4"), false);
  assert.equal(isFileRef("assign:coder"), false);
  assert.equal(isFileRef("recall:a1"), false);
  assert.equal(isFileRef("subagent-9f3a4b2c"), false);
  assert.equal(isFileRef("lib/collab/model.ts"), true);
  assert.equal(isFileRef("README.md"), true);
  assert.equal(isFileRef("C:\\Pi\\PiForge\\tsconfig.json"), true);
  assert.deepEqual(fileRefs(["#1", "assign:ui", "a/b.ts"]), ["a/b.ts"]);
});

test("子 Agent 动过的文件算进来：派活之后板头数字必须变", () => {
  const files = touchedFiles(
    [entry(2, ["task:x", "docs/plan.md"])],
    [
      {
        toolCalls: [
          { id: "c1", name: "edit", status: "ok", startedAt: NOW - 5_000, endedAt: NOW - 4_000, refs: ["lib/collab/clock.ts"] },
          { id: "c2", name: "bash", status: "ok", startedAt: NOW - 3_000, endedAt: NOW - 2_000, refs: ["lib/collab/clock.ts", "npm test"] },
        ],
      },
    ],
  );
  assert.deepEqual(files.sort(), ["docs/plan.md", "lib/collab/clock.ts"]);
});

test("buildView.stats.files：只数真文件，且包含子 Agent 的工具产物", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    board: [entry(2, ["assign:coder", "#3", "src/a.ts"])],
    subagents: [
      subagent({
        id: "b",
        name: "Coder",
        toolCalls: [{ id: "c1", name: "write", status: "ok", startedAt: NOW - 2_000, endedAt: NOW - 1_000, refs: ["src/b.ts"] }],
      }),
    ],
    fleet: [],
  });
  assert.equal(view.stats.files, 2, "src/a.ts + src/b.ts；assign: 与 #3 不算");
});

test("没有文件时必须是 0，不能把派活记录算成文件", () => {
  const view = buildView({
    now: NOW,
    sessionId: "s1",
    board: [entry(2, ["assign:coder", "assign:qa"], "task")],
    subagents: [],
    fleet: [],
  });
  assert.equal(view.stats.files, 0);
});
