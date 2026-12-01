import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FabricService } from "./fabric-service.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-notify-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("B 干完主动推 task_done：A 的台账不用等对账就变 done", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `nt-a-${process.pid}` });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `nt-b-${process.pid}`,
    labels: () => ["build"],
    runner: {
      async run() {
        return { summary: "远程干完了", files: ["src/x.ts"], exitCode: 0, result: Buffer.from("bytes") };
      },
    },
  });
  try {
    await svcA.start();
    await svcB.start();
    for (const [from, to, name] of [
      [svcA, svcB, "机-B"],
      [svcB, svcA, "机-A"],
    ] as const) {
      const paired = from.pair({
        nodeId: to.nodeId,
        publicKey: to.identity.publicKey,
        name,
        address: "127.0.0.1",
        port: to.port,
        grants: "workspace-rw+bash",
      });
      assert.equal(paired.ok, true);
    }
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);
    await waitFor(() => svcB.connectionStates()[svcA.nodeId] === "online", 5_000);

    const dispatched = await svcA.dispatch({
      prompt: "跑构建",
      labels: ["build"],
      estimatedMs: 300_000,
      deadlineClass: "build",
    });
    assert.equal(dispatched.ok, true);
    if (!dispatched.ok) return;

    // 关键：不调 reconcile，等推送把状态推成 done
    await waitFor(() => svcA.outbound.get(dispatched.taskId)?.state === "done", 5_000);
    const record = svcA.outbound.get(dispatched.taskId);
    assert.equal(record?.summary, "远程干完了");
    assert.deepEqual(record?.files, ["src/x.ts"]);
    assert.equal(record?.finishedAt !== null, true);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("B 失败也推 task_failed", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `nf-a-${process.pid}` });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `nf-b-${process.pid}`,
    runner: {
      async run() {
        throw new Error("model overloaded");
      },
    },
  });
  try {
    await svcA.start();
    await svcB.start();
    for (const [from, to, name] of [
      [svcA, svcB, "机-B"],
      [svcB, svcA, "机-A"],
    ] as const) {
      from.pair({
        nodeId: to.nodeId,
        publicKey: to.identity.publicKey,
        name,
        address: "127.0.0.1",
        port: to.port,
        grants: "workspace-rw+bash",
      });
    }
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);
    await waitFor(() => svcB.connectionStates()[svcA.nodeId] === "online", 5_000);

    const dispatched = await svcA.dispatch({
      prompt: "干一件会失败的事",
      estimatedMs: 300_000,
      deadlineClass: "build",
    });
    assert.equal(dispatched.ok, true);
    if (!dispatched.ok) return;
    await waitFor(() => svcA.outbound.get(dispatched.taskId)?.state === "failed", 5_000);
    assert.match(svcA.outbound.get(dispatched.taskId)?.error ?? "", /model overloaded/);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("进度：runner 上报的真实里程碑按 2 秒节流，并落进两端台账", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `pg-a-${process.pid}` });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `pg-b-${process.pid}`,
    runner: {
      async run(input) {
        // 连续 5 次上报：只有第一条能过（2 秒窗口内其余全被节流）
        for (let index = 0; index < 5; index += 1) {
          input.onProgress({ code: "workspace_ready", text: `阶段 ${index}` });
        }
        return { summary: "done", files: [], exitCode: 0 };
      },
    },
  });
  try {
    await svcA.start();
    await svcB.start();
    for (const [from, to, name] of [
      [svcA, svcB, "机-B"],
      [svcB, svcA, "机-A"],
    ] as const) {
      from.pair({
        nodeId: to.nodeId,
        publicKey: to.identity.publicKey,
        name,
        address: "127.0.0.1",
        port: to.port,
        grants: "workspace-rw+bash",
      });
    }
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);
    await waitFor(() => svcB.connectionStates()[svcA.nodeId] === "online", 5_000);

    const dispatched = await svcA.dispatch({
      prompt: "跑一个会报进度的活",
      estimatedMs: 300_000,
      deadlineClass: "build",
    });
    assert.equal(dispatched.ok, true);
    if (!dispatched.ok) return;
    await waitFor(() => svcA.outbound.get(dispatched.taskId)?.state === "done", 5_000);
    const record = svcA.outbound.get(dispatched.taskId);
    // 只有第一条进度过了节流；终态后保留最后一次，不会被清空
    assert.equal(record?.progress, "阶段 0");
    assert.ok((record?.progressAt ?? 0) > 0);
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

test("进程内 runner 的里程碑按顺序推进到「正在收集改动与结论」", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fabric-progress-"));
  try {
    const { createSubagentRunner } = await import("./fabric-runner.ts");
    const seen: string[] = [];
    const runner = createSubagentRunner(dir, {
      prepareWorkspace: async () => ({ cwd: dir }),
      spawn: async () => ({ ok: true, text: "完成" }),
    });
    await runner.run({
      taskId: "aaaaaaaaaaaaaaaa",
      prompt: "干活",
      workspaceHint: "",
      grant: "workspace-rw",
      tools: [],
      input: null,
      signal: new AbortController().signal,
      onProgress: (note) => seen.push(note.text),
    });
    assert.deepEqual(seen, ["已在隔离工作区就绪", "子会话开始执行", "正在收集改动与结论"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("进度带结构化 code/params：接收方按自己语言渲染，兜底文案仍在", async () => {
  const a = tempDir();
  const b = tempDir();
  const svcA = new FabricService({ agentDir: a.dir, host: "127.0.0.1", port: 0, ctx: `pc-a-${process.pid}` });
  const svcB = new FabricService({
    agentDir: b.dir,
    host: "127.0.0.1",
    port: 0,
    ctx: `pc-b-${process.pid}`,
    runner: {
      async run(input) {
        input.onProgress({ code: "tool_running", params: { tool: "bash", detail: "npm test" }, text: "正在 bash：npm test" });
        return { summary: "done", files: [], exitCode: 0 };
      },
    },
  });
  try {
    await svcA.start();
    await svcB.start();
    for (const [from, to, name] of [
      [svcA, svcB, "机-B"],
      [svcB, svcA, "机-A"],
    ] as const) {
      from.pair({
        nodeId: to.nodeId,
        publicKey: to.identity.publicKey,
        name,
        address: "127.0.0.1",
        port: to.port,
        grants: "workspace-rw+bash",
      });
    }
    await waitFor(() => svcA.connectionStates()[svcB.nodeId] === "online", 5_000);
    await waitFor(() => svcB.connectionStates()[svcA.nodeId] === "online", 5_000);

    const dispatched = await svcA.dispatch({
      prompt: "跑测试",
      estimatedMs: 300_000,
      deadlineClass: "build",
    });
    assert.equal(dispatched.ok, true);
    if (!dispatched.ok) return;
    await waitFor(() => svcA.outbound.get(dispatched.taskId)?.state === "done", 5_000);
    const record = svcA.outbound.get(dispatched.taskId);
    assert.equal(record?.progressCode, "tool_running");
    assert.deepEqual(record?.progressParams, { tool: "bash", detail: "npm test" });
    assert.equal(record?.progress, "正在 bash：npm test");
  } finally {
    await svcA.stop();
    await svcB.stop();
    a.cleanup();
    b.cleanup();
  }
});

