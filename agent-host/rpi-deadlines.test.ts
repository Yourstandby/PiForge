import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRpiSession, sendRpiMessage, closeRpiSession, listRpiSessions } from "./rpi-sessions.ts";
import type { AgentRuntimeHost, AgentRuntimeSession } from "./runtimes/agent-runtime.ts";
import {
  RPI_CONTROL_CALL_TIMEOUT_MS,
  RPI_CONTROL_HOST_DEADLINE_MS,
  RPI_CREATE_CALL_TIMEOUT_MS,
  RPI_CREATE_HOST_DEADLINE_MS,
  RPI_SEND_CALL_TIMEOUT_MS,
  RPI_SEND_HOST_DEADLINE_MS,
} from "../contract/rpi-deadlines.ts";

/**
 * 这条链的历史病灶：调用方先超时、宿主后完成 —— 前端标「未送达」，上游却真的
 * 受理了；用户重发撞上「会话忙」。修法只有一条规则：**宿主先到点，自己说清楚**。
 */

test("预算不变量：宿主每一跳都短于调用方超时", () => {
  assert.ok(RPI_CREATE_HOST_DEADLINE_MS < RPI_CREATE_CALL_TIMEOUT_MS);
  assert.ok(RPI_SEND_HOST_DEADLINE_MS < RPI_SEND_CALL_TIMEOUT_MS);
  assert.ok(RPI_CONTROL_HOST_DEADLINE_MS < RPI_CONTROL_CALL_TIMEOUT_MS);
});

test("路由真的读这份契约：不许再写回字面量超时", () => {
  const routes = [
    "../app/api/rpi/sessions/route.ts",
    "../app/api/rpi/sessions/[id]/messages/route.ts",
    "../app/api/rpi/sessions/[id]/route.ts",
  ];
  for (const relative of routes) {
    const source = readFileSync(new URL(relative, import.meta.url), "utf8");
    assert.match(source, /contract\/rpi-deadlines\.ts/, `${relative} 必须读共享预算`);
    assert.doesNotMatch(
      source,
      /timeoutMs:\s*\d/,
      `${relative} 里出现了字面量超时：调用方一旦比宿主短，「未送达」就回来了`,
    );
  }
});

test("建会话：宿主自己到点报 RUNTIME_TIMEOUT，并收掉半成品子进程", async () => {
  let disposed = 0;
  const host: AgentRuntimeHost = {
    id: "rpi",
    start: () => new Promise<void>(() => {}),
    createSession: async () => {
      throw new Error("start 没回来就不该建会话");
    },
    dispose: async () => {
      disposed += 1;
    },
  };

  await assert.rejects(
    createRpiSession({ cwd: "/tmp/project", sessionId: "slow-start", host }, { createMs: 20 }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "RUNTIME_TIMEOUT");
      return true;
    },
  );
  // 注册表里没有它，也就没人会再关它：必须在失败路径上收尸。
  assert.equal(disposed, 1);
  assert.equal(listRpiSessions().some((entry) => entry.sessionId === "slow-start"), false);
});

test("发送：上游不答受理时先 abort 再报 RUNTIME_TIMEOUT，running 归位", async () => {
  let aborts = 0;
  const session: AgentRuntimeSession = {
    runtimeId: "rpi",
    sessionId: "hang",
    capabilities: new Set(["prompt", "abort", "events"] as const),
    sdk: null,
    sendPrompt: () => new Promise<void>(() => {}),
    abort: async () => {
      aborts += 1;
    },
    onEvent: () => () => {},
    dispose: async () => {},
  };
  const host: AgentRuntimeHost = {
    id: "rpi",
    start: async () => {},
    createSession: async () => session,
    dispose: async () => {},
  };

  await createRpiSession({ cwd: "/tmp/project", sessionId: "hang", host });
  await assert.rejects(sendRpiMessage("hang", "你好", { sendMs: 20 }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "RUNTIME_TIMEOUT");
    return true;
  });
  // 没人再等这条 prompt：上游也得被掐掉，否则会话卡在"没人收的任务"上。
  assert.equal(aborts, 1);
  assert.equal(listRpiSessions().find((entry) => entry.sessionId === "hang")?.running, false);
  await closeRpiSession("hang");
});
