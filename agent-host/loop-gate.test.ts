/**
 * loop 级集成测试：**真**跑 runLoop，把"命令绿但产物没生成 / 要人批 / 评审打回"三条链走完。
 *
 * 为什么非要集成测试：这三个闸门都发生在 verify 之后、标记 verified 之前，
 * 单测各模块都过，不代表这段编排接对了。这里用真 plan 文件、真契约、真账本，
 * 只把 worker 和命令执行换成假的 —— 换掉的两端本来就不属于被测逻辑。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyPlan, loadProjectPlan, saveProjectPlan } from "./project-plan.ts";
import { runLoop, type LoopEvent } from "./loop-driver.ts";
import { decideApproval } from "./approval-gate.ts";
import { pendingFeedback, reviewRounds } from "./feedback-ledger.ts";
import { loadKnowledge } from "./loop-knowledge.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-loop-gate-"));
}

function writeContract(cwd: string, taskId: string, contract: Record<string, unknown>): void {
  mkdirSync(join(cwd, ".pi", "tasks", taskId), { recursive: true });
  writeFileSync(join(cwd, ".pi", "tasks", taskId, "contract.json"), JSON.stringify({ version: 1, ...contract }, null, 2), "utf8");
}

/** 单节点计划，依赖为空，验收命令固定。 */
function seedPlan(cwd: string): void {
  const plan = emptyPlan({ projectId: "p1", requirement: "做一件事", taskIds: ["t1"] });
  saveProjectPlan(cwd, plan);
}

const okRun = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });

test("命令绿但产物没生成 → 打回；补上产物才 verified", async () => {
  const cwd = workspace();
  try {
    seedPlan(cwd);
    writeContract(cwd, "t1", { artifacts: [{ path: "docs/README.md" }] });
    const events: LoopEvent[] = [];
    let dispatched = 0;

    const result = await runLoop({
      cwd,
      dispatch: async () => {
        dispatched += 1;
        // 第一次不写产物（模拟"只改了测试"），第二次补上。
        if (dispatched >= 2) {
          mkdirSync(join(cwd, "docs"), { recursive: true });
          writeFileSync(join(cwd, "docs", "README.md"), "# ok\n", "utf8");
        }
        return { ok: true };
      },
      verifyCommands: async () => ({ ok: true, commands: ["node --test"] }),
      run: okRun,
      onEvent: (event) => events.push(event),
    });

    assert.equal(result.outcome, "complete");
    assert.equal(result.plan?.nodes[0].status, "verified");
    assert.ok(events.some((event) => event.type === "artifact-missing"), "产物闸门必须真的拦过一次");
    assert.ok(dispatched >= 2);
    // 通过后才写知识线：失败不该产生"已验证"的结论
    assert.equal(loadKnowledge(cwd)[0]?.taskId, "t1");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("契约要求人批 → 停在 awaiting-approval；批准后重跑同一个 loop 就能续上", async () => {
  const cwd = workspace();
  try {
    seedPlan(cwd);
    writeContract(cwd, "t1", { approval: "human" });

    const first = await runLoop({
      cwd,
      dispatch: async () => ({ ok: true }),
      verifyCommands: async () => ({ ok: true, commands: ["node --test"] }),
      run: okRun,
    });
    assert.equal(first.outcome, "awaiting-approval");
    assert.equal(first.plan?.nodes[0].status, "pending", "没批就不算完成");

    const loaded = loadProjectPlan(cwd);
    assert.equal(loaded?.ok, true);
    if (!loaded || !loaded.ok) return;
    decideApproval(cwd, "t1", "approve");

    const second = await runLoop({
      cwd,
      dispatch: async () => ({ ok: true }),
      verifyCommands: async () => ({ ok: true, commands: ["node --test"] }),
      run: okRun,
    });
    // 批准只清掉待批；节点仍需再跑一遍才能 verified —— 门不能替机器发合格证。
    assert.equal(second.plan?.nodes[0].status, "verified");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("评审打回不扣 attempt，意见进账本，下一轮带着意见重派", async () => {
  const cwd = workspace();
  try {
    seedPlan(cwd);
    writeContract(cwd, "t1", {});
    let reviews = 0;
    const briefs: string[] = [];

    const result = await runLoop({
      cwd,
      dispatch: async (_node, context) => {
        briefs.push((context.feedback ?? []).join("\n"));
        return { ok: true };
      },
      verifyCommands: async () => ({ ok: true, commands: ["node --test"] }),
      run: okRun,
      review: async () => {
        reviews += 1;
        return reviews === 1 ? { verdict: "revise", issues: ["README 没写启动命令"] } : { verdict: "pass" };
      },
    });

    assert.equal(result.outcome, "complete");
    assert.equal(result.plan?.nodes[0].status, "verified");
    assert.equal(result.plan?.nodes[0].attempt, 1, "评审打回不能消耗 attempt");
    assert.equal(reviewRounds(cwd, "t1"), 1);
    assert.match(briefs[1] ?? "", /README 没写启动命令/, "第二轮必须带上评审意见");
    // 意见喂过就标已喂：同一句话不该喂第三次
    assert.equal(pendingFeedback(cwd, "t1").length, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
