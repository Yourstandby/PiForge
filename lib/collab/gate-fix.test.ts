import test from "node:test";
import assert from "node:assert/strict";
import { gateFixDraft, type GateFixView } from "./gate-fix.ts";

/**
 * 「解除阻塞」分流的守卫：人按下去之后发出去的那一条，必须与 Gate 上红着的**第一行**对应。
 *
 * 这条分支第一次写就写错过（#51）：不管卡在哪一条都发同一句催办，于是卡在 quiet 时
 * 人跑去又交了一次东西、卡在 deliver 时人跑去回了一句问话。分流规则从组件里搬出来
 * 就是为了能在这里逐个锁住。
 */
function makeView(
  blockedBy: GateFixView["gate"]["blockedBy"],
  opts: {
    conditions?: GateFixView["gate"]["conditions"];
    triage?: GateFixView["triage"];
  } = {},
): GateFixView {
  return {
    gate: {
      conditions: opts.conditions ?? blockedBy.map((id) => ({ id, pass: false, value: "" })),
      blockedBy,
    },
    triage: opts.triage ?? [],
  };
}

test("卡在 quiet：发的是回答那条提问，正文就是提问原文", () => {
  const draft = gateFixDraft(
    makeView(["quiet"], {
      triage: [{ code: "open-question", count: 1, detail: "先出图还是先出 API？" }],
    }),
  );
  assert.deepEqual(draft, { kind: "answer-question", detail: "先出图还是先出 API？" });
});

test("卡在 quiet 但拿不到提问原文：空串，不许拼出字面量 undefined", () => {
  const draft = gateFixDraft(makeView(["quiet"], { triage: [{ code: "open-question", count: 1 }] }));
  assert.deepEqual(draft, { kind: "answer-question", detail: "" });
});

test("卡在 quiet 却没有未决提问：退回催办，不假装在回答谁", () => {
  const draft = gateFixDraft(makeView(["quiet"], { triage: [{ code: "stalled", count: 1 }] }));
  assert.deepEqual(draft, { kind: "nudge", ids: ["quiet"], key: "quiet" });
});

test("卡在 reviewed：叫另一个席位复核，带上还在等的那条交付", () => {
  const draft = gateFixDraft(
    makeView(["reviewed"], { conditions: [{ id: "reviewed", pass: false, value: "#12" }] }),
  );
  assert.deepEqual(draft, { kind: "ask-review", value: "#12" });
});

test("卡在 reviewed 但没有在等的交付：value 为空串，不写成字面量 undefined", () => {
  const draft = gateFixDraft(makeView(["reviewed"]));
  assert.deepEqual(draft, { kind: "ask-review", value: "" });
});

test("卡在 deliver：原样催一次，key 由整组阻塞项按顺序拼成", () => {
  const draft = gateFixDraft(makeView(["verify", "deliver"]));
  assert.deepEqual(draft, { kind: "nudge", ids: ["verify", "deliver"], key: "verify|deliver" });
});

test("分流只看第一个未通过条件：quiet 排在 deliver 后面就不算「回答提问」", () => {
  const draft = gateFixDraft(
    makeView(["deliver", "quiet"], {
      triage: [{ code: "open-question", count: 1, detail: "这版验收口径是什么？" }],
    }),
  );
  assert.deepEqual(draft, { kind: "nudge", ids: ["deliver", "quiet"], key: "deliver|quiet" });
});

test("只剩 idle 在卡：不发任何指令，返回 wait（催办只会让 idle 更红）", () => {
  /*
   * 真实事故（黑板 #7）：gate 报「没有运行中的 Agent」，人点「解除阻塞」→ 发一条催办
   * → 主 Agent 被叫起来 → 它一跑 idle 又变红 → 再点再发。板上长出一串自指记录，
   * 而这条条件永远不可能由一条指令满足。
   */
  assert.deepEqual(gateFixDraft(makeView(["idle"])), { kind: "wait", ids: ["idle"], key: "idle" });
});

test("idle 和其它条件一起卡：照常催其它条件（只挡掉「只有 idle」那种空转）", () => {
  assert.deepEqual(gateFixDraft(makeView(["deliver", "idle"])), {
    kind: "nudge",
    ids: ["deliver", "idle"],
    key: "deliver|idle",
  });
});

