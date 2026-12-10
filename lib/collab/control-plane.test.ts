import test from "node:test";
import assert from "node:assert/strict";
import {
  assertDataPlaneText,
  classifyControlIntent,
  controlWorker,
  DATA_PLANE_COMMANDS,
  CONTROL_PLANE_COMMANDS,
} from "./control-plane.ts";

test("两个面不许有交集：abort 不在数据面里", () => {
  const overlap = DATA_PLANE_COMMANDS.filter((command) =>
    (CONTROL_PLANE_COMMANDS as readonly string[]).includes(command),
  );
  assert.deepEqual(overlap, []);
  assert.equal((DATA_PLANE_COMMANDS as readonly string[]).includes("abort"), false);
});

test("句首命令 + 指向 worker 的对象 → 认出是控制意图", () => {
  assert.equal(classifyControlIntent("中断这个会话")?.action, "interrupt");
  assert.equal(classifyControlIntent("请停掉当前这一轮")?.action, "interrupt");
  assert.equal(classifyControlIntent("重启这个 agent")?.action, "restart");
  assert.equal(classifyControlIntent("重新启动 worker")?.action, "restart");
});

test("显式标记优先，且大小写不敏感", () => {
  assert.equal(classifyControlIntent("看下日志 [@control:interrupt]")?.action, "interrupt");
  assert.equal(classifyControlIntent("[@CONTROL:RESTART]")?.action, "restart");
});

test("描述句不是命令：句中出现动词一律放行", () => {
  assert.equal(classifyControlIntent("它自己退出了，我看下日志"), null);
  assert.equal(classifyControlIntent("我打断了这个思路，换一种写法"), null);
  assert.equal(classifyControlIntent("这个进程吃得很多内存"), null);
  assert.equal(classifyControlIntent("把中断处理加进这个会话的日志里"), null);
});

test("有动词没对象也不算命令：不替人脑补", () => {
  assert.equal(classifyControlIntent("重启一下"), null);
  assert.equal(classifyControlIntent("停止"), null);
});

test("数据面闸门：命中就抛，且错误里给出正确入口", () => {
  assert.throws(
    () => assertDataPlaneText("请中断这个会话"),
    /controlWorker\(sessionId, "interrupt"\)/,
  );
  assert.throws(() => assertDataPlaneText("[@control:restart]"), /restart/);
  /* 正常文本必须放行：闸门不许挡人干活。 */
  assert.doesNotThrow(() => assertDataPlaneText("收尾守卫：还有 2 项未终结"));
  assert.doesNotThrow(() => assertDataPlaneText(""));
});

test("interrupt 真发 abort 命令；失败如实回报", async () => {
  const sent: Record<string, unknown>[] = [];
  const ok = await controlWorker("interrupt", {
    post: async (command) => {
      sent.push(command);
    },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(sent, [{ type: "abort" }]);

  const failed = await controlWorker("interrupt", {
    post: async () => {
      throw new Error("会话没在跑");
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.reason ?? "", /会话没在跑/);
});

test("收尾守卫的续轮文案不会被闸门误拦（闸门不许挡自己的补漏）", () => {
  const text =
    "收尾守卫：上一轮结束时 loop 计划里还有未终结的活（running:a、blocked:b），而监督心跳已经过期。" +
    "先用 loop_status 看一眼进度，再按 loop_next 判断是继续这一轮还是收尾。";
  assert.equal(classifyControlIntent(text), null);
  assert.doesNotThrow(() => assertDataPlaneText(text, "follow-up 通道"));
});

test("restart 不假装成功：明确拒绝并说清为什么", async () => {
  let posted = 0;
  const outcome = await controlWorker("restart", {
    post: async () => {
      posted += 1;
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal(posted, 0, "拒绝的路径不许真发命令");
  assert.match(outcome.reason ?? "", /重建会话/);
});
