import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TOKEN_CAP,
  MAX_ATTEMPTS,
  MAX_CRASHES,
  MAX_SAME_FINGERPRINT,
  emptyPlan,
  loadProjectPlan,
  markRunning,
  markVerified,
  newNode,
  parseProjectPlan,
  projectPlanPath,
  readyNodes,
  recordCrash,
  recordFailure,
  recordUsage,
  retryModeFor,
  saveProjectPlan,
  splittableBlockedNodes,
  splitNode,
  totalUsage,
  type ProjectPlan,
} from "./project-plan.ts";

function rawPlan(nodes: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    projectId: "p1",
    requirement: "测试用需求",
    nodes,
    integrationVerify: [],
    tokenCap: DEFAULT_TOKEN_CAP,
    usdCap: 0,
    usage: {},
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function mustParse(raw: unknown): ProjectPlan {
  const parsed = parseProjectPlan(raw);
  if (!parsed.ok) throw new Error(`解析失败：${parsed.errors.map((e) => e.code).join(",")}`);
  return parsed.plan;
}

function withTempDir(run: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "piforge-plan-"));
  try {
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("合法计划能原样解析回来", () => {
  const plan = emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a", "b"], now: 7 });
  const parsed = mustParse(JSON.parse(JSON.stringify(plan)));
  assert.deepEqual(parsed.nodes.map((node) => node.taskId), ["a", "b"]);
  assert.equal(parsed.tokenCap, DEFAULT_TOKEN_CAP);
  assert.equal(parsed.createdAt, 7);
});

test("解析是 fail-closed：重复 id / 缺依赖 / 自依赖 / 成环 / cap<=0 全部拒绝", () => {
  const cases: Array<[string, unknown]> = [
    ["E_TASK_DUP", rawPlan([{ taskId: "a", status: "pending" }, { taskId: "a", status: "pending" }])],
    ["E_DEP_MISSING", rawPlan([{ taskId: "a", status: "pending", dependsOn: ["ghost"] }])],
    ["E_SELF_DEP", rawPlan([{ taskId: "a", status: "pending", dependsOn: ["a"] }])],
    [
      "E_DEP_CYCLE",
      rawPlan([
        { taskId: "a", status: "pending", dependsOn: ["b"] },
        { taskId: "b", status: "pending", dependsOn: ["a"] },
      ]),
    ],
    ["E_TOKEN_CAP", rawPlan([], { tokenCap: 0 })],
    ["E_PLAN_VERSION", rawPlan([], { version: 99 })],
  ];
  for (const [code, raw] of cases) {
    const parsed = parseProjectPlan(raw);
    assert.equal(parsed.ok, false, `${code} 应该被拒绝`);
    if (parsed.ok) continue;
    assert.ok(
      parsed.errors.some((error) => error.code === code),
      `期望 ${code}，实际 ${parsed.errors.map((e) => e.code).join(",")}`,
    );
  }
});

test("计划原子落盘：读完不留 .tmp，且能读回同样的节点", () => {
  withTempDir((cwd) => {
    const plan = emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a", "b"] });
    saveProjectPlan(cwd, plan);
    const loaded = loadProjectPlan(cwd);
    assert.ok(loaded && loaded.ok);
    if (!loaded || !loaded.ok) return;
    assert.deepEqual(loaded.plan.nodes.map((node) => node.taskId), ["a", "b"]);
    assert.deepEqual(readdirSync(join(cwd, ".pi")), ["project.json"]);
  });
});

test("没有 project.json 时返回 null，不伪造空计划", () => {
  withTempDir((cwd) => {
    assert.equal(loadProjectPlan(cwd), null);
    assert.ok(projectPlanPath(cwd).endsWith(join(".pi", "project.json")));
  });
});

test("坏掉的 project.json 报错而不是猜着修", () => {
  withTempDir((cwd) => {
    saveProjectPlan(cwd, emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a"] }));
    writeFileSync(projectPlanPath(cwd), '{"version":1,"projectId":"p1","nodes":', "utf8");
    const loaded = loadProjectPlan(cwd);
    assert.ok(loaded && !loaded.ok);
    if (!loaded || loaded.ok) return;
    assert.equal(loaded.errors[0]?.code, "E_PLAN_JSON");
  });
});

test("readyNodes 只放行依赖全绿的任务", () => {
  const plan = emptyPlan({ projectId: "p1", requirement: "r" });
  const nodes = [newNode({ taskId: "a" }), newNode({ taskId: "b", dependsOn: ["a"] })];
  const base: ProjectPlan = { ...plan, nodes };

  assert.deepEqual(readyNodes(base).map((node) => node.taskId), ["a"]);
  assert.deepEqual(readyNodes(markVerified(base, "a")).map((node) => node.taskId), ["b"]);
});

test("重派分级：1-2 续跑，3 换脑", () => {
  assert.equal(retryModeFor(1), "continue");
  assert.equal(retryModeFor(2), "continue");
  assert.equal(retryModeFor(3), "fresh-session");
  assert.equal(MAX_ATTEMPTS, 3);
});

test("verify 失败按 attempt 递进，用尽后 blocked", () => {
  let plan: ProjectPlan = { ...emptyPlan({ projectId: "p1", requirement: "r" }), nodes: [newNode({ taskId: "a" })] };
  plan = markRunning(plan, ["a"]);

  const first = recordFailure(plan, "a", "fp-1");
  assert.equal(first.blocked, false);
  assert.equal(first.retryMode, "continue");
  plan = first.plan;
  assert.equal(plan.nodes[0]?.attempt, 2);

  const second = recordFailure(markRunning(plan, ["a"]), "a", "fp-2");
  assert.equal(second.blocked, false);
  assert.equal(second.retryMode, "fresh-session");
  plan = second.plan;
  assert.equal(plan.nodes[0]?.attempt, 3);

  const third = recordFailure(markRunning(plan, ["a"]), "a", "fp-3");
  assert.equal(third.blocked, true);
  assert.equal(third.retryMode, null);
  assert.equal(third.plan.nodes[0]?.status, "blocked");
});

test("相同失败指纹连续两次就 blocked —— 判据有问题时重派没有意义", () => {
  assert.equal(MAX_SAME_FINGERPRINT, 2);
  let plan: ProjectPlan = { ...emptyPlan({ projectId: "p1", requirement: "r" }), nodes: [newNode({ taskId: "a" })] };
  plan = markRunning(plan, ["a"]);

  const first = recordFailure(plan, "a", "same-fp");
  assert.equal(first.blocked, false);
  assert.equal(first.plan.nodes[0]?.sameFingerprint, 1);

  const second = recordFailure(first.plan, "a", "same-fp");
  assert.equal(second.blocked, true);
  assert.ok((second.reason ?? "").includes("相同失败"));
  assert.equal(second.plan.nodes[0]?.status, "blocked");
});

test("不同指纹不会误判成死循环", () => {
  let plan: ProjectPlan = { ...emptyPlan({ projectId: "p1", requirement: "r" }), nodes: [newNode({ taskId: "a" })] };
  plan = markRunning(plan, ["a"]);
  const first = recordFailure(plan, "a", "fp-1");
  const second = recordFailure(first.plan, "a", "fp-2");
  assert.equal(second.blocked, false);
  assert.equal(second.plan.nodes[0]?.sameFingerprint, 1);
});

test("崩溃不消耗 attempt，但有独立上限", () => {
  assert.equal(MAX_CRASHES, 2);
  let plan: ProjectPlan = { ...emptyPlan({ projectId: "p1", requirement: "r" }), nodes: [newNode({ taskId: "a" })] };
  plan = markRunning(plan, ["a"]);

  const first = recordCrash(plan, "a");
  assert.equal(first.blocked, false);
  assert.equal(first.plan.nodes[0]?.attempt, 1, "崩溃不该扣 attempt");
  assert.equal(first.plan.nodes[0]?.crashes, 1);

  const second = recordCrash(first.plan, "a");
  assert.equal(second.blocked, false);

  const third = recordCrash(second.plan, "a");
  assert.equal(third.blocked, true);
  assert.equal(third.plan.nodes[0]?.status, "blocked");
});

test("拆分重接依赖：下游改成依赖两个子任务都绿", () => {
  const base: ProjectPlan = {
    ...emptyPlan({ projectId: "p1", requirement: "r" }),
    nodes: [
      { ...newNode({ taskId: "a" }), status: "blocked" },
      newNode({ taskId: "b", dependsOn: ["a"] }),
    ],
  };

  const outcome = splitNode(base, "a", [{ taskId: "a1" }, { taskId: "a2" }]);
  assert.equal(outcome.ok, true);
  const byId = new Map(outcome.plan.nodes.map((node) => [node.taskId, node]));
  assert.deepEqual(byId.get("a")?.splitInto, ["a1", "a2"]);
  assert.deepEqual(byId.get("b")?.dependsOn, ["a1", "a2"]);
  assert.equal(byId.get("a1")?.splitFrom, "a");
  assert.equal(byId.get("a1")?.status, "pending");
  // a 原本没有依赖，所以两个子任务立刻可派；关键是被重接的是 b
  assert.deepEqual(readyNodes(outcome.plan).map((node) => node.taskId).sort(), ["a1", "a2"]);
});

test("只准拆一层：子任务再 blocked 也不许拆", () => {
  const base: ProjectPlan = {
    ...emptyPlan({ projectId: "p1", requirement: "r" }),
    nodes: [{ ...newNode({ taskId: "a" }), status: "blocked" }],
  };
  const first = splitNode(base, "a", [{ taskId: "a1" }, { taskId: "a2" }]);
  assert.equal(first.ok, true);

  const childBlocked: ProjectPlan = {
    ...first.plan,
    nodes: first.plan.nodes.map((node) =>
      node.taskId === "a1" ? { ...node, status: "blocked" as const } : node,
    ),
  };
  const second = splitNode(childBlocked, "a1", [{ taskId: "a1x" }, { taskId: "a1y" }]);
  assert.equal(second.ok, false);
  assert.ok((second.reason ?? "").includes("不许再拆"));
  assert.deepEqual(splittableBlockedNodes(childBlocked), []);
});

test("splittableBlockedNodes 只挑原始任务，不挑已拆的和子任务", () => {
  const base: ProjectPlan = {
    ...emptyPlan({ projectId: "p1", requirement: "r" }),
    nodes: [
      { ...newNode({ taskId: "a" }), status: "blocked" },
      { ...newNode({ taskId: "b" }), status: "blocked", splitFrom: "z" },
      { ...newNode({ taskId: "c" }), status: "blocked", splitInto: ["c1", "c2"] },
    ],
  };
  assert.deepEqual(splittableBlockedNodes(base).map((node) => node.taskId), ["a"]);
});

test("用量按任务记账，项目侧是求和而不是并存的第二份真相", () => {
  let plan = emptyPlan({ projectId: "p1", requirement: "r", taskIds: ["a", "b"] });
  plan = recordUsage(plan, "a", { tokens: 100 });
  plan = recordUsage(plan, "a", { tokens: 50 });
  plan = recordUsage(plan, "b", { tokens: 25, usd: 0.5 });
  assert.deepEqual(totalUsage(plan), { tokens: 175, usd: 0.5 });
});
