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
    unverifiedSeats?: GateFixView["unverifiedSeats"];
  } = {},
): GateFixView {
  return {
    gate: {
      conditions: opts.conditions ?? blockedBy.map((id) => ({ id, pass: false, value: "" })),
      blockedBy,
    },
    triage: opts.triage ?? [],
    ...(opts.unverifiedSeats ? { unverifiedSeats: opts.unverifiedSeats } : {}),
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
  /* 这一轮已经派过活：deliver 红才是「缺证据」。一条指令都没发过时走 recruit，见下。 */
  const draft = gateFixDraft({ ...makeView(["verify", "deliver"]), board: { people: 4, dispatches: 3 } });
  assert.deepEqual(draft, { kind: "nudge", ids: ["verify", "deliver"], key: "verify|deliver" });
});

test("分流只看第一个未通过条件：quiet 排在 deliver 后面就不算「回答提问」", () => {
  const draft = gateFixDraft(
    {
      ...makeView(["deliver", "quiet"], {
        triage: [{ code: "open-question", count: 1, detail: "这版验收口径是什么？" }],
      }),
      board: { people: 4, dispatches: 3 },
    },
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
  /* 已经派过活：这里不是空板，照原样催。 */
  assert.deepEqual(gateFixDraft({ ...makeView(["deliver", "idle"]), board: { people: 4, dispatches: 2 } }), {
    kind: "nudge",
    ids: ["deliver", "idle"],
    key: "deliver|idle",
  });
});


test("空板（一条指令都没发过）：不发催办，返回 recruit", () => {
  /*
   * 真实来路（本轮人报的 bug）：一进协作页 gate 就红在「黑板上有交付物」，点
   * 「解除阻塞」发出去的是一句 note —— 它既不是派活，又让 deliver 一条不变，
   * 于是按钮点了等于没点。缺的不是证据，是活儿还没派出去。
   */
  assert.deepEqual(gateFixDraft(makeView(["deliver"])), {
    kind: "recruit",
    ids: ["deliver"],
    key: "recruit",
  });
  /* 派过活之后再红 deliver，才是"缺证据"，照旧催。 */
  const after = gateFixDraft({ ...makeView(["deliver", "quiet"]), board: { people: 4, dispatches: 3 } });
  assert.equal(after.kind, "nudge");
});

test("卡在 verify：点名是哪个席位、差什么，而不是再发一句「请补齐」", () => {
  /*
   * 真实来路（黑板 #13）：gate 卡在「全部子 Agent 通过校验」，人点「解除阻塞」只得到
   * 「gate 还阻塞在这些条件上，请补齐：… 全部子 Agent 通过校验」—— 没说谁、没说差什么，
   * 人只能去右栏一个个点开，于是同一句话反复发进板子。
   */
  const draft = gateFixDraft(
    makeView(["verify"], {
      unverifiedSeats: [
        { name: "Coder", reason: "完成报告包含 2 条测试/构建失败证据" },
        { name: "QA", reason: "只引用了测试文件或命令，但没有执行结果" },
      ],
    }),
  );
  assert.deepEqual(draft, {
    kind: "ask-verify",
    detail: "Coder：完成报告包含 2 条测试/构建失败证据 · QA：只引用了测试文件或命令，但没有执行结果",
  });
});

test("卡在 verify 但拿不到席位原因：退回催办，不编造谁没通过", () => {
  assert.deepEqual(gateFixDraft(makeView(["verify"])), {
    kind: "nudge",
    ids: ["verify"],
    key: "verify",
  });
});

