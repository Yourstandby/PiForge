import test from "node:test";
import assert from "node:assert/strict";
import {
  createDelegateRound,
  delegateMessage,
  delegateVerdict,
  guardToolCall,
  isDelegateEnabled,
  isWriteTool,
  topLevelOf,
  touchedRoots,
  writeToolPaths,
} from "./delegate-gate.ts";

test("topLevelOf 的各类分支与 touchedRoots 去重保序", () => {
  assert.equal(topLevelOf("./lib/collab/prose.ts"), "lib");
  assert.equal(topLevelOf("agent-host\\x\\y.ts"), "agent-host");
  assert.equal(topLevelOf("agent-host/x/y.ts"), "agent-host");
  assert.equal(topLevelOf("README.md"), "(root)");
  assert.equal(topLevelOf(""), "");
  assert.equal(topLevelOf("D:/Pi/PiForge/lib/x.ts"), "(root)");
  assert.deepEqual(touchedRoots(["lib/a.ts", "lib/b.ts", "agent-host/c.ts", "lib/c.ts"]), [
    "lib",
    "agent-host",
  ]);
  assert.deepEqual(touchedRoots([]), []);
});

test("默认关闭，只有 1/on/true 才开，enabled:false 一律放行", () => {
  assert.equal(isDelegateEnabled({}), false);
  assert.equal(isDelegateEnabled({ PIFORGE_DELEGATE: "on" }), true);
  assert.equal(isDelegateEnabled({ PIFORGE_DELEGATE: " 1 " }), true);
  assert.equal(isDelegateEnabled({ PIFORGE_DELEGATE: "yes" }), false);

  const crossDir = {
    touched: ["lib/a.ts", "agent-host/b.ts"],
    delegated: false,
  };
  assert.deepEqual(delegateVerdict(crossDir, { enabled: false }), { allow: true, reason: "off" });
  assert.equal(delegateMessage(delegateVerdict(crossDir, { enabled: false })), null);
});

test("同一顶层目录 10 个文件只算一处改动", () => {
  const touched = Array.from({ length: 10 }, (_, i) => `lib/collab/file-${i}.ts`);
  const verdict = delegateVerdict({ touched, delegated: false }, { enabled: true });
  assert.deepEqual(verdict, { allow: true, reason: "single-root" });
});

test("跨 lib + agent-host 且未派活 → 拒绝并给出席位建议", () => {
  const verdict = delegateVerdict(
    { touched: ["lib/collab/prose.ts", "agent-host/board.ts"], delegated: false },
    { enabled: true },
  );
  assert.equal(verdict.allow, false);
  assert.equal(verdict.reason, "delegate-required");
  if (verdict.allow) return;
  assert.deepEqual(verdict.roots, ["lib", "agent-host"]);
  assert.match(verdict.suggestion, /fleet assign/);
  assert.match(verdict.suggestion, /solo:/);
  assert.match(delegateMessage(verdict) ?? "", /2 个顶层目录/);
});

test("已派活或写了 solo 理由放行，纯空白理由不算逃逸", () => {
  const touched = ["lib/a.ts", "agent-host/b.ts"];
  assert.deepEqual(delegateVerdict({ touched, delegated: true }, { enabled: true }), {
    allow: true,
    reason: "delegated",
  });
  assert.deepEqual(
    delegateVerdict({ touched, delegated: false, soloReason: "这块注释我刚读过" }, { enabled: true }),
    { allow: true, reason: "solo" },
  );
  const blank = delegateVerdict({ touched, delegated: false, soloReason: "  " }, { enabled: true });
  assert.equal(blank.allow, false);
  assert.equal(blank.reason, "delegate-required");
});

test("minRoots:3 时两个目录放行", () => {
  const verdict = delegateVerdict(
    { touched: ["lib/a.ts", "agent-host/b.ts"], delegated: false },
    { enabled: true, minRoots: 3 },
  );
  assert.deepEqual(verdict, { allow: true, reason: "single-root" });
});

test("写类工具与落盘路径：write/edit 读 path，apply_patch 读补丁头，读类工具不算", () => {
  assert.equal(isWriteTool("write"), true);
  assert.equal(isWriteTool("apply_patch"), true);
  assert.equal(isWriteTool("read"), false);
  assert.deepEqual(writeToolPaths("write", { path: "lib/a.ts", content: "x" }), ["lib/a.ts"]);
  assert.deepEqual(writeToolPaths("edit", { path: "./agent-host/b.ts", edits: [] }), ["./agent-host/b.ts"]);
  assert.deepEqual(
    writeToolPaths("apply_patch", {
      patch: "*** Begin Patch\n*** Update File: lib/a.ts\n@@\n*** Add File: agent-host/b.ts\n",
    }),
    ["lib/a.ts", "agent-host/b.ts"],
  );
  assert.deepEqual(writeToolPaths("read", { path: "lib/a.ts" }), []);
});

test("闸门没开：guardToolCall 返回 null 且连事实都不记（未开闸路径一字不改）", () => {
  const round = createDelegateRound();
  assert.equal(guardToolCall(round, "write", { path: "lib/a.ts" }, {}), null);
  assert.equal(guardToolCall(round, "write", { path: "agent-host/b.ts" }, { PIFORGE_DELEGATE: "0" }), null);
  assert.deepEqual(round.facts(), { touched: [], delegated: false });
});

test("开闸后：第一次落盘放行，第二轮顶层目录的落盘被拦并给出派活说法", () => {
  const round = createDelegateRound();
  const env = { PIFORGE_DELEGATE: "1" };
  assert.equal(guardToolCall(round, "write", { path: "lib/a.ts" }, env), null);
  const blocked = guardToolCall(round, "edit", { path: "agent-host/b.ts" }, env);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /2 个顶层目录/);
  assert.match(blocked?.reason ?? "", /fleet assign/);
  round.reset();
  assert.deepEqual(round.facts(), { touched: [], delegated: false });
});

test("开闸后本题派过活就放行：spawn 类工具或入参里写了 assign: 都算", () => {
  const env = { PIFORGE_DELEGATE: "on" };
  const spawned = createDelegateRound();
  guardToolCall(spawned, "spawn_agent", { task: "改 agent-host" }, env);
  assert.equal(guardToolCall(spawned, "write", { path: "lib/a.ts" }, env), null);
  assert.equal(guardToolCall(spawned, "write", { path: "agent-host/b.ts" }, env), null);
  assert.equal(spawned.facts().delegated, true);

  const boarded = createDelegateRound();
  guardToolCall(boarded, "board_update", { text: "@Coder 收 lib assign:Codex" }, env);
  assert.equal(guardToolCall(boarded, "write", { path: "lib/a.ts" }, env), null);
  assert.equal(guardToolCall(boarded, "write", { path: "agent-host/b.ts" }, env), null);
});
