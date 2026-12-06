import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBranchName, sanitizeBranchName } from "./branch-name.ts";

function withRepo(run: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "piforge-branch-"));
  try {
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function writeContract(
  cwd: string,
  taskId: string,
  slices: Array<{ id: string; paths: string[]; branchName?: string }>,
): void {
  const dir = join(cwd, ".pi", "tasks", taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "contract.json"),
    JSON.stringify({ taskId, slices: slices.map((slice) => ({ ...slice, verify: ["npx tsc --noEmit"] })) }),
    "utf8",
  );
}

function writeActive(cwd: string, taskId: string): void {
  mkdirSync(join(cwd, ".pi", "tasks"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "tasks", "active.json"), JSON.stringify({ taskId }), "utf8");
}

const TWO_SLICES = [
  { id: "w1", paths: ["lib/render"] },
  { id: "w2", paths: ["components/preview"] },
];

test("显式分支名说了算，且会被清洗成 git 能接受的样子", () => {
  const result = resolveBranchName({ cwd: "/nowhere", explicit: " my branch/v1.2 ", taskId: "t1" });
  assert.equal(result.branchName, "my-branch/v1.2");
  assert.equal(result.source, "explicit");
});

test("按路径归到唯一一片 -> worker/<taskId>/<sliceId>", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    const result = resolveBranchName({ cwd, taskId: "t1", task: "改 lib/render/foo.ts 的渲染逻辑" });
    assert.equal(result.branchName, "worker/t1/w1");
    assert.equal(result.source, "slice");
    assert.equal(result.sliceId, "w1");
  });
});

test("切片自己声明了 branchName 就用它", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", [{ id: "w1", paths: ["lib/render"], branchName: "feature/render-v2" }]);
    const result = resolveBranchName({ cwd, taskId: "t1", task: "改 lib/render/foo.ts" });
    assert.equal(result.branchName, "feature/render-v2");
    assert.equal(result.source, "slice");
    assert.match(result.reason, /自己声明/);
  });
});

test("一次派活命中多片 -> 退回任务级分支，并说明切分有问题", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    const result = resolveBranchName({
      cwd,
      taskId: "t1",
      task: "同时改 lib/render/foo.ts 和 components/preview/bar.tsx",
    });
    assert.equal(result.branchName, "task/t1");
    assert.equal(result.source, "task");
    assert.match(result.reason, /多片/);
  });
});

test("路径不属于任何切片 -> 任务级分支", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    const result = resolveBranchName({ cwd, taskId: "t1", task: "改 docs/readme.md" });
    assert.equal(result.branchName, "task/t1");
    assert.match(result.reason, /没有任何切片覆盖/);
  });
});

test("brief 里没写路径 -> 任务级分支，不硬猜", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    const result = resolveBranchName({ cwd, taskId: "t1", task: "把渲染搞快点" });
    assert.equal(result.branchName, "task/t1");
    assert.match(result.reason, /没写要改的路径/);
  });
});

test("没有契约 -> null，让调用方用自己的默认名", () => {
  withRepo((cwd) => {
    const result = resolveBranchName({ cwd, taskId: "ghost", task: "改 lib/render/foo.ts" });
    assert.equal(result.branchName, null);
    assert.equal(result.source, "none");
    assert.equal(result.taskId, "ghost");
  });
});

test("没有 taskId 时回落到 active.json 指针", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    writeActive(cwd, "t1");
    const result = resolveBranchName({ cwd, task: "改 lib/render/foo.ts" });
    assert.equal(result.branchName, "worker/t1/w1");
    assert.equal(result.taskId, "t1");
  });
});

test("显式 taskId 优先于 active.json 指针", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    writeContract(cwd, "t2", [{ id: "x1", paths: ["lib/render"] }]);
    writeActive(cwd, "t1");
    const result = resolveBranchName({ cwd, taskId: "t2", task: "改 lib/render/foo.ts" });
    assert.equal(result.branchName, "worker/t2/x1");
  });
});

test("没有 taskId 也没有指针 -> null，不去猜最近改过的契约", () => {
  withRepo((cwd) => {
    writeContract(cwd, "t1", TWO_SLICES);
    const result = resolveBranchName({ cwd, task: "改 lib/render/foo.ts" });
    assert.equal(result.branchName, null);
    assert.equal(result.source, "none");
  });
});

test("坏掉的契约不猜，直接回落", () => {
  withRepo((cwd) => {
    const dir = join(cwd, ".pi", "tasks", "t1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "contract.json"), '{"slices":', "utf8");
    const result = resolveBranchName({ cwd, taskId: "t1", task: "改 lib/render/foo.ts" });
    assert.equal(result.branchName, "task/t1");
    assert.equal(result.source, "task");
  });
});

test("清洗：git 会拒的字符全部收掉", () => {
  const cases: Array<[string, string]> = [
    ["feature 有空格", "feature-有空格"],
    ["feat~^:?*[x]", "feat-x"],
    ["a..b", "a.b"],
    ["/leading-slash", "leading-slash"],
    ["trailing-slash/", "trailing-slash"],
    ["double//slash", "double/slash"],
    ["dash--dash", "dash-dash"],
    ["name.lock", "name"],
    ["   ", ""],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitizeBranchName(input), expected, `清洗 ${JSON.stringify(input)}`);
  }
});
