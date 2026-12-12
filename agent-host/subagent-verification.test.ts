import test from "node:test";
import assert from "node:assert/strict";
import { checkSubagentVerification } from "./subagent-verification.ts";

type Call = { name: string; detail?: string; status: "running" | "ok" | "error" };
const noTools: Call[] = [];
const readOk: Call[] = [{ name: "read", detail: "src/auth.ts", status: "ok" }];

test("passing test/build text plus a successful read-only call is verified", () => {
  for (const output of ["Ran `npm test`: 12 passed, 0 failed.", "tsc --noEmit: 0 errors"]) {
    const result = checkSubagentVerification({ output, toolCalls: readOk });
    assert.equal(result.verified, true);
    assert.match(result.reason, /通过证据/);
    assert.ok(result.evidence.length > 0);
  }
});

test("text-only claims are unverified even when they say tests passed", () => {
  const npm = checkSubagentVerification({
    output: "Ran `npm test`: 12 passed, 0 failed.",
    toolCalls: noTools,
  });
  assert.equal(npm.verified, false);
  assert.match(npm.reason, /只有文本自述/);
});

test("failed or missing evidence is never verified", () => {
  const empty = checkSubagentVerification({ output: "", toolCalls: noTools });
  assert.equal(empty.verified, false);
  assert.match(empty.reason, /未找到/);

  const failing = checkSubagentVerification({
    output: "Ran npm test: 3 tests failed.",
    toolCalls: readOk,
  });
  assert.equal(failing.verified, false);
  assert.match(failing.reason, /失败证据/);

  const failedTool = checkSubagentVerification({
    output: "Ran npm test: 3 passed, 0 failed.",
    toolCalls: [{ name: "read", detail: "src/auth.ts", status: "error" }],
  });
  assert.equal(failedTool.verified, false);
  assert.match(failedTool.reason, /没有实际工具调用证据/);
});

test("does not count negated or merely referenced tests as verification", () => {
  const negated = checkSubagentVerification({
    output: "I could not run tests in this read-only sub-agent; tests passed in a previous run.",
    toolCalls: readOk,
  });
  assert.equal(negated.verified, false);

  const referenceOnly = checkSubagentVerification({
    output: "Relevant coverage lives in src/auth.test.ts.",
    toolCalls: [{ name: "read", detail: "src/auth.test.ts", status: "ok" }],
  });
  assert.equal(referenceOnly.verified, false);
  assert.equal(referenceOnly.required, false, "只引用测试文件不是「该验没验」，不该阻塞 gate");
  assert.match(referenceOnly.reason, /没有执行结果/);
  assert.ok(referenceOnly.evidence.some((line) => line.includes("auth.test.ts")));
});

test("shell commands alone are weak evidence", () => {
  const result = checkSubagentVerification({
    output: "I inspected the failing area but have no run results.",
    toolCalls: [{ name: "bash", detail: "npm test", status: "ok" }],
  });
  assert.equal(result.verified, false);
  assert.equal(result.required, false, "跑了命令却没贴结果 = 没验过，不是验了没过");
  assert.ok(result.evidence.some((line) => line.startsWith("command: npm test")));
});

test("只读派活（review/investigate）不该把 gate 永久卡死", () => {
  // Coder/UI/QA 席位是只读的，跑不了测试；报告里指到具体文件 + 真读过 => 已核对。
  const review = checkSubagentVerification({
    output: "附件走 processImageFile -> PendingAttachment.bytes，见 lib/collab/attachments.ts:42。",
    toolCalls: [
      { name: "read", detail: "lib/collab/attachments.ts", status: "ok" },
      { name: "grep", detail: "writeAttachment", status: "ok" },
    ],
  });
  assert.equal(review.verified, true);
  assert.match(review.reason, /只读核对/);

  // 只有空话、没读到任何文件：仍然不算通过。
  const vague = checkSubagentVerification({
    output: "看起来没问题。",
    toolCalls: [{ name: "read", detail: "a.ts", status: "ok" }],
  });
  assert.equal(vague.verified, false);

  // 读到文件的调用全失败：也不算。
  const failedRead = checkSubagentVerification({
    output: "见 lib/collab/attachments.ts:42。",
    toolCalls: [{ name: "read", detail: "lib/collab/attachments.ts", status: "error" }],
  });
  assert.equal(failedRead.verified, false);
});

test("声称跑不了测试 / 测试失败时，不退回只读核对", () => {
  const negated = checkSubagentVerification({
    output: "I could not run tests, but lib/x.ts:10 looks right.",
    toolCalls: [{ name: "read", detail: "lib/x.ts", status: "ok" }],
  });
  assert.equal(negated.verified, false);

  const failing = checkSubagentVerification({
    output: "npm test: 2 failed. See lib/x.ts:10.",
    toolCalls: [{ name: "read", detail: "lib/x.ts", status: "ok" }],
  });
  assert.equal(failing.verified, false);
  assert.match(failing.reason, /失败证据/);
});

test("tone：通过证据 + 只跑了 bash 测试命令也算 passed（不再强制 read）", () => {
  const result = checkSubagentVerification({
    output: "All tests passed: 24 passing, 0 failing.",
    toolCalls: [{ name: "bash", detail: "npm test", status: "ok" }],
  });
  assert.equal(result.verified, true);
  assert.equal(result.tone, "passed", "证据在，只是没调 read —— 不该再判未验证");
  assert.equal(result.required, true);
});

test("tone：自称通过但没有任何工具调用 = unproven，仍算有义务（gate 照旧阻塞）", () => {
  const result = checkSubagentVerification({
    output: "vitest run: 12 passed.",
    toolCalls: [],
  });
  assert.equal(result.verified, false);
  assert.equal(result.tone, "unproven");
  assert.equal(result.required, true);
});

test("tone：失败证据 = failed（和「没验过」区分开，只有它该画红）", () => {
  const result = checkSubagentVerification({
    output: "npm test → 3 tests failed.",
    toolCalls: [{ name: "bash", detail: "npm test", status: "ok" }],
  });
  assert.equal(result.tone, "failed");
  assert.equal(result.required, true);
});

test("tone：只读工具名扩充后，search_text / list_files 也算核对过", () => {
  const result = checkSubagentVerification({
    output: "结论见 lib/collab/model.ts:1648。",
    toolCalls: [{ name: "search_text", detail: "verificationRequired", status: "ok" }],
  });
  assert.equal(result.tone, "passed", "MCP 搜索工具是这只机器人的主要读法，名字必须认");
});

test("没有测试迹象的产出：verified 仍为 false，但 required 为 false（gate 不拿它当阻塞）", () => {
  const styling = checkSubagentVerification({
    output: "改了 app/collab-patches.css 的栏宽与字号。",
    toolCalls: [
      { name: "read", detail: "app/collab-patches.css", status: "ok" },
      { name: "edit", detail: "app/collab-patches.css", status: "ok" },
    ],
  });
  assert.equal(styling.verified, false);
  assert.equal(styling.required, false);
});

test("有测试迹象的产出：required 为 true（失败才算阻塞证据）", () => {
  const ran = checkSubagentVerification({
    output: "npm test: 2 failed.",
    toolCalls: [{ name: "read", detail: "lib/x.ts", status: "ok" }],
  });
  assert.equal(ran.verified, false);
  assert.equal(ran.required, true);

  const passed = checkSubagentVerification({
    output: "tsc --noEmit: 0 errors, tests passed.",
    toolCalls: [{ name: "read", detail: "lib/x.ts", status: "ok" }],
  });
  assert.equal(passed.verified, true);
  assert.equal(passed.required, true);
});
