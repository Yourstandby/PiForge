import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROFILES, STEPS, resolveProfile } from "./lib/verify-steps.mjs";

/**
 * Fabric 的体积与依赖守卫。
 *
 * 口径说明（「小于 1MB」怎么量）：
 *   - 跨机 Fabric **不新增任何可执行产物**：没有第二个二进制、没有新依赖，
 *     全部随 agent-host 打包。所以这里量的是**源码字节 + 依赖白名单**，
 *     比量 release 包更早、更稳定，不依赖一次真实打包。
 *   - 预算留足余量：运行时源码 ≤ 215KB（v0.12.5 起约 205KB，其中 firewall.ts 是
 *     Windows 入站放行，属系统集成而非协议面），含测试 ≤ 420KB。
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FABRIC_DIR = path.join(repoRoot, "agent-host", "fabric");
const CONTRACT_FILE = path.join(repoRoot, "contract", "domains", "fabric.ts");
// 2026-02 提到 215KB：新增 firewall.ts（Windows 入站放行）约 12KB，
// 再往下压只能砍注释——这条预算的目的是「别悄悄涨」，不是「削足适履」。
// 2026-03 提到 220KB：派活结果卡片化 + 入站可见可中断（约 +10KB）。
// 报告解析已挪去 agent-host/subagent-report.ts（它属于子 Agent 报告契约，不属于 Fabric），
// 剩下涨的都是视图模型本身；同样不靠砍注释换绿灯。
// 2026-04 提到 265KB：远程会话续跑（task.followup / task.close、会话登记与 TTL 回收、
// 历史重放）约 +23KB。这是协议面本身：帧、台账字段、B 侧会话生命周期，
// 不是视图模型；续跑要的就是「同一上下文多轮」，砍注释换绿灯只会让下次改动更盲。
const RUNTIME_BUDGET_BYTES = 265_000;
const TOTAL_BUDGET_BYTES = 480_000;

function fabricFiles() {
  const files = readdirSync(FABRIC_DIR)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(FABRIC_DIR, name));
  files.push(CONTRACT_FILE);
  return files;
}

const isTest = (file) => file.endsWith(".test.ts");

test("Fabric 源码体积在预算内（<> 1MB：运行时 <=265KB，含测试 <=480KB）", () => {
  let runtime = 0;
  let total = 0;
  for (const file of fabricFiles()) {
    const size = statSync(file).size;
    total += size;
    if (!isTest(file)) runtime += size;
  }
  assert.ok(runtime > 0, "fabric 模块不见了？");
  assert.ok(runtime <= RUNTIME_BUDGET_BYTES, `fabric 运行时源码 ${runtime}B 超出 ${RUNTIME_BUDGET_BYTES}B 预算`);
  assert.ok(total <= TOTAL_BUDGET_BYTES, `fabric 源码（含测试）${total}B 超出 ${TOTAL_BUDGET_BYTES}B 预算`);
});

test("Fabric 只许用 node 内置与仓内相对导入：一个第三方依赖都不许加", () => {
  const offenders = [];
  for (const file of fabricFiles()) {
    const source = readFileSync(file, "utf8");
    const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
    for (const specifier of specifiers) {
      const isBuiltin = specifier.startsWith("node:");
      const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
      if (!isBuiltin && !isRelative) {
        offenders.push(`${path.relative(repoRoot, file)} -> ${specifier}`);
      }
    }
    for (const match of source.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
      if (!match[1].startsWith("node:")) {
        offenders.push(`${path.relative(repoRoot, file)} -> require(${match[1]})`);
      }
    }
  }
  assert.deepEqual(offenders, [], `fabric 出现了第三方依赖：\n${offenders.join("\n")}`);
});

test("fabric-budget 已挂进 verify 档位：默认档与闸门档都要跑到", () => {
  assert.ok(STEPS["fabric-budget"], "verify-steps 里缺少 fabric-budget 步骤");
  assert.equal(STEPS["fabric-budget"].kind, "script");
  assert.equal(STEPS["fabric-budget"].file, "scripts/fabric-budget.test.mjs");
  for (const profile of ["changed", "precommit", "full", "ci", "ci-full", "prod"]) {
    const ids = resolveProfile(profile).map((step) => step.id);
    assert.ok(ids.includes("fabric-budget"), `档位 ${profile} 缺少 fabric-budget（否则体积会悄悄涨回去）`);
  }
  // groups 必须覆盖 agent-host 与 contract：改这两处的代码才会触发它。
  assert.deepEqual(STEPS["fabric-budget"].groups.sort(), ["agent-host", "contract"]);
  assert.ok(PROFILES.changed.steps.includes("fabric-budget"));
});
