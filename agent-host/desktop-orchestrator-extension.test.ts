import assert from "node:assert/strict";
import test from "node:test";
import { DOMAIN_ROUTES } from "../lib/domain-tools.ts";
import {
  ORCHESTRATOR_ACTIONS,
  ORCHESTRATOR_MERGE_TOOL,
  ORCHESTRATOR_SPAWN_TOOL,
  ORCHESTRATOR_STATUS_TOOL,
} from "./desktop-orchestrator-extension.ts";

/**
 * 这条防的是真实事故：DOMAIN_ROUTES.orchestrator 少了 merge 路由，
 * registerDomainAction 抛 "no route for orchestrator.merge"，整个扩展工厂中断，
 * spawn/status 的注册一并在运行时丢掉 —— 表面看工具存在（facade 由 DOMAIN_ROUTES
 * 静态生成），dispatch 却找不到目标，报 "Tool orchestrator_spawn not found"。
 */
test("orchestrator 扩展登记的动作集合 == DOMAIN_ROUTES.orchestrator", () => {
  const routed = DOMAIN_ROUTES.orchestrator.map((route) => route.action).sort();
  assert.deepEqual([...ORCHESTRATOR_ACTIONS].sort(), routed);
});

test("每个 action 的工具名两边一致（改常量别忘了路由表）", () => {
  const expected = new Map<string, string>([
    ["spawn", ORCHESTRATOR_SPAWN_TOOL],
    ["status", ORCHESTRATOR_STATUS_TOOL],
    ["merge", ORCHESTRATOR_MERGE_TOOL],
  ]);
  for (const route of DOMAIN_ROUTES.orchestrator) {
    assert.equal(route.tool, expected.get(route.action), "action=" + route.action + " 的工具名漂移");
  }
});
