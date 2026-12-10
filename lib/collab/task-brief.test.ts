import test from "node:test";
import assert from "node:assert/strict";
import {
  BRIEF_SECTIONS,
  deliveryPolicyOrDefault,
  describeDeliveryPolicy,
  MERGE_AUTHORITIES,
  TASK_DELIVERY_MODES,
  auditSliceBrief,
  assertTaskBrief,
  buildTaskBrief,
  definitionOfDone,
  resolveDeliveryPolicy,
} from "./task-brief.ts";
import { evaluateTaskContract } from "../../agent-host/task-contract-gate.ts";

test("交付策略拒绝猜值：缺 mode / 缺 mergeAuthority / 非法值都抛", () => {
  assert.throws(() => resolveDeliveryPolicy({}), /缺 delivery mode/);
  assert.throws(() => resolveDeliveryPolicy({ mode: "fast" }), /delivery mode 必须是/);
  assert.throws(
    () => resolveDeliveryPolicy({ mode: "canonical" }),
    /缺 merge authority/,
    "merge authority 与 mode 正交，不许从它推断",
  );
  assert.deepEqual(resolveDeliveryPolicy({ mode: "local-only", mergeAuthority: "human" }), {
    mode: "local-only",
    mergeAuthority: "human",
  });
});

test("默认策略：两个都没给就按 canonical + human，并标出「未显式声明」", () => {
  const resolved = deliveryPolicyOrDefault({});
  assert.deepEqual(resolved.policy, { mode: "canonical", mergeAuthority: "human" });
  assert.equal(resolved.explicit, false);
  assert.match(describeDeliveryPolicy(resolved), /未显式声明/);

  const explicit = deliveryPolicyOrDefault({ mode: "local-only", mergeAuthority: "human" });
  assert.equal(explicit.explicit, true);
  assert.doesNotMatch(describeDeliveryPolicy(explicit), /未显式声明/);
  assert.match(describeDeliveryPolicy(explicit), /local-only/);

  /* 半声明比不声明更危险：人以为自己定过合并权限了。 */
  assert.throws(() => deliveryPolicyOrDefault({ mode: "canonical" }), /缺 merge authority/);
});

test("三种交付形态的验收口径互不相同", () => {
  const done = TASK_DELIVERY_MODES.map((mode) => definitionOfDone(mode).join("|"));
  assert.equal(new Set(done).size, TASK_DELIVERY_MODES.length);
  assert.match(definitionOfDone("local-only")[0], /不 push、不开 PR/);
  assert.match(definitionOfDone("canonical")[0], /--full/);
});

test("生成的 brief 四段齐全，默认带三条安全边界", () => {
  const brief = buildTaskBrief({
    taskId: "t1",
    intent: "把登录页的错误提示改成人话",
    spec: "只改文案。这次不做：重构整个表单",
    mode: "direct-pr",
    mergeAuthority: "human",
  });
  for (const title of Object.values(BRIEF_SECTIONS)) assert.ok(brief.includes(title), title + " 缺失");
  assert.match(brief, /worktree/);
  assert.match(brief, /不许改判据/);
  assert.match(brief, /合并权限：human/);
  assert.deepEqual(auditSliceBrief(brief), [], "自己生成的 brief 必须干净");
});

test("空 brief 与未分段各只报一条，不刷屏", () => {
  assert.equal(auditSliceBrief("").length, 1);
  const unsectioned = auditSliceBrief("自包含的派活说明：改哪些文件、验收标准、不许越界");
  assert.equal(unsectioned.length, 1);
  assert.match(unsectioned[0], /没分段/);
});

test("分段了才逐段检查：缺段逐条报", () => {
  const partial = BRIEF_SECTIONS.intent + "\n改一下\n";
  const problems = auditSliceBrief(partial);
  assert.ok(problems.some((item) => item.includes("构建规格")));
  assert.ok(problems.some((item) => item.includes("验收方式")));
  assert.ok(problems.some((item) => item.includes("安全边界")));
});

test("意图段带说话人标签算问题：转述会被当验收条件", () => {
  const brief = buildTaskBrief({
    taskId: "t2",
    intent: "船长：把提示改成人话",
    spec: "只改文案",
    mode: "canonical",
    mergeAuthority: "human",
  });
  assert.ok(auditSliceBrief(brief).some((item) => item.includes("说话人标签")));
});

test("意图段出现范围扩大词算问题：那是把原话扩写成通用目标", () => {
  const brief = buildTaskBrief({
    taskId: "t3",
    intent: "把登录错误提示改成人话，顺便把所有报错都统一处理",
    spec: "只改文案",
    mode: "canonical",
    mergeAuthority: "human",
  });
  const problems = auditSliceBrief(brief);
  assert.ok(problems.some((item) => item.includes("顺便")));
});

test("残留占位符算问题", () => {
  const brief = BRIEF_SECTIONS.intent + "\n{TASK}\n";
  assert.ok(auditSliceBrief(brief).some((item) => item.includes("{TASK}")));
  assert.throws(() => assertTaskBrief(brief), /任务书不合格/);
});

test("契约闸门接线：切片 brief 的问题进 warnings，不阻断派活", () => {
  const contract = JSON.stringify({
    taskId: "wire",
    slices: [
      {
        id: "s1",
        paths: ["lib/"],
        verify: ["npm run verify -- --changed"],
        brief: "自包含说明，没分段",
      },
    ],
  });
  const verdict = evaluateTaskContract(contract, "wire");
  assert.equal(verdict.ok, true, "警告不许把在跑的东西卡死");
  assert.ok((verdict.warnings ?? []).some((item) => item.includes("没分段")));
  assert.ok(MERGE_AUTHORITIES.includes("human"));
});
