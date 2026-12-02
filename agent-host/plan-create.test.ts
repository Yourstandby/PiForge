import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectPlan } from "./project-plan.ts";
import { contractPathFor, validatePlanCreate, writePlanBundle, type PlanCreateInput } from "./plan-create.ts";

function input(patch: Partial<PlanCreateInput> = {}): PlanCreateInput {
  return {
    projectId: "p1",
    requirement: "把渲染改快",
    tasks: [
      {
        taskId: "a",
        brief: "改 lib/render/foo.ts",
        paths: ["lib/render"],
        verify: ["npx tsc --noEmit"],
      },
      {
        taskId: "b",
        brief: "改 components/preview/bar.tsx",
        paths: ["components/preview"],
        verify: ["node --test components/preview/x.test.ts"],
        dependsOn: ["a"],
      },
    ],
    integrationVerify: ["npm run verify -- --full"],
    ...patch,
  };
}

function withRepo(run: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "piforge-plan-create-"));
  try {
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function codes(list: { code: string }[]): string[] {
  return list.map((item) => item.code);
}

test("合法拆解通过校验", () => {
  const result = validatePlanCreate(input());
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(result.issues, []);
});

test("重复任务 id", () => {
  const base = input();
  const result = validatePlanCreate({
    ...base,
    tasks: [...base.tasks, { ...(base.tasks[0] as PlanCreateInput["tasks"][0]) }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result.issues).includes("E_TASK_DUP"));
});

test("验收命令不在白名单直接拦", () => {
  const result = validatePlanCreate(
    input({ tasks: [{ taskId: "a", brief: "x", paths: ["lib/a"], verify: ["npm run dev"] }] }),
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result.issues).includes("E_INTERACTIVE"));
});

test("没声明 paths / 没写 brief", () => {
  const result = validatePlanCreate(
    input({ tasks: [{ taskId: "a", brief: "  ", paths: [], verify: ["npx tsc --noEmit"] }] }),
  );
  const found = codes(result.issues);
  assert.ok(found.includes("E_PATHS_EMPTY"));
  assert.ok(found.includes("E_BRIEF_EMPTY"));
});

test("没有依赖关系却声明了相交路径 -> 拦（它们会同时改同一批文件）", () => {
  const result = validatePlanCreate(
    input({
      tasks: [
        { taskId: "a", brief: "x", paths: ["lib/render"], verify: ["npx tsc --noEmit"] },
        { taskId: "b", brief: "y", paths: ["lib/render/sub"], verify: ["npx tsc --noEmit"] },
      ],
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result.issues).includes("E_PATHS_CONCURRENT_OVERLAP"));
});

test("有依赖关系时路径重叠是正常的（串行改同一批文件）", () => {
  const result = validatePlanCreate(
    input({
      tasks: [
        { taskId: "a", brief: "x", paths: ["lib/render"], verify: ["npx tsc --noEmit"] },
        { taskId: "b", brief: "y", paths: ["lib/render/sub"], verify: ["npx tsc --noEmit"], dependsOn: ["a"] },
      ],
    }),
  );
  assert.equal(result.ok, true, JSON.stringify(result.issues));
});

test("成环被结构校验拦住", () => {
  const result = validatePlanCreate(
    input({
      tasks: [
        { taskId: "a", brief: "x", paths: ["lib/a"], verify: ["npx tsc --noEmit"], dependsOn: ["b"] },
        { taskId: "b", brief: "y", paths: ["lib/b"], verify: ["npx tsc --noEmit"], dependsOn: ["a"] },
      ],
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result.issues).includes("E_DEP_CYCLE"));
});

test("integrationVerify 用会挂住的命令被拦", () => {
  const result = validatePlanCreate(input({ integrationVerify: ["npm run dev"] }));
  assert.equal(result.ok, false);
  assert.ok(codes(result.issues).includes("E_INTERACTIVE"));
});

test("落盘：写 project.json 与每任务契约，且能读回来", () => {
  withRepo((cwd) => {
    const result = writePlanBundle(cwd, input(), { now: 7 });
    assert.equal(result.ok, true, JSON.stringify(result.issues));
    assert.equal(result.written.length, 3);

    const loaded = loadProjectPlan(cwd);
    assert.ok(loaded?.ok);
    if (!loaded?.ok) return;
    assert.equal(loaded.plan.projectId, "p1");
    assert.deepEqual(loaded.plan.nodes.map((node) => node.taskId), ["a", "b"]);
    assert.deepEqual(loaded.plan.nodes[1]?.dependsOn, ["a"]);
    assert.deepEqual(loaded.plan.integrationVerify, ["npm run verify -- --full"]);

    const contract = JSON.parse(readFileSync(contractPathFor(cwd, "a"), "utf8"));
    assert.deepEqual(contract.slices[0].paths, ["lib/render"]);
    assert.deepEqual(contract.slices[0].verify, ["npx tsc --noEmit"]);
    assert.equal(contract.slices[0].brief, "改 lib/render/foo.ts");
  });
});

test("绝不写 active.json —— 那是共享指针，写了会改别的会话的闸门行为", () => {
  withRepo((cwd) => {
    writePlanBundle(cwd, input());
    assert.equal(existsSync(join(cwd, ".pi", "tasks", "active.json")), false);
    assert.deepEqual(readdirSync(join(cwd, ".pi")).sort(), ["project.json", "tasks"]);
  });
});

test("已有计划就拒绝覆盖", () => {
  withRepo((cwd) => {
    assert.equal(writePlanBundle(cwd, input()).ok, true);
    const again = writePlanBundle(cwd, input({ projectId: "p2" }));
    assert.equal(again.ok, false);
    assert.equal(again.issues[0]?.code, "E_PLAN_EXISTS");
    // 原来的计划没被动过
    const loaded = loadProjectPlan(cwd);
    assert.ok(loaded?.ok);
    assert.equal(loaded?.ok ? loaded.plan.projectId : "", "p1");
  });
});

test("overwrite: true 才覆盖", () => {
  withRepo((cwd) => {
    assert.equal(writePlanBundle(cwd, input()).ok, true);
    const again = writePlanBundle(cwd, input({ projectId: "p2" }), { overwrite: true });
    assert.equal(again.ok, true);
    const loaded = loadProjectPlan(cwd);
    assert.equal(loaded?.ok ? loaded.plan.projectId : "", "p2");
  });
});

test("校验不过时一个文件都不写（不留半成品中间状态）", () => {
  withRepo((cwd) => {
    const result = writePlanBundle(
      cwd,
      input({ tasks: [{ taskId: "a", brief: "x", paths: ["lib/a"], verify: ["npm run dev"] }] }),
    );
    assert.equal(result.ok, false);
    assert.equal(existsSync(join(cwd, ".pi")), false);
  });
});
