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
 *   - 预算留足余量：运行时源码 ≤ 200KB（实测约 90KB），含测试 ≤ 420KB。
 *   - **进程入口单列**：`daemon*.ts` 是 `--fabric-only` 独立进程的入口，不进 Electron 的
 *     启动路径，混进「运行时源码」会稀释这个闸门原本要防的事（Fabric 拖慢冷启动）。
 *     它自己有一个更小的上限，防止入口被当成垃圾桶乱塞逻辑。
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FABRIC_DIR = path.join(repoRoot, "packages", "fabric", "src");
const CONTRACT_FILE = path.join(repoRoot, "contract", "domains", "fabric.ts");
const RUNTIME_BUDGET_BYTES = 200_000;
const TOTAL_BUDGET_BYTES = 420_000;
/** 独立进程入口（daemon / daemon-runner）的合计上限。 */
const ENTRY_BUDGET_BYTES = 45_000;

function fabricFiles() {
  const files = readdirSync(FABRIC_DIR)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(FABRIC_DIR, name));
  files.push(CONTRACT_FILE);
  return files;
}

const isTest = (file) => file.endsWith(".test.ts");
/** 进程入口：不随 agent-host 打包、不进 Electron 冷启动路径。 */
const isEntry = (file) => /[\\/]daemon(-runner)?\.ts$/.test(file);

test("Fabric 源码体积在预算内（<> 1MB：运行时 <=200KB，含测试 <=420KB）", () => {
  let runtime = 0;
  let entry = 0;
  let total = 0;
  for (const file of fabricFiles()) {
    const size = statSync(file).size;
    total += size;
    if (isTest(file)) continue;
    if (isEntry(file)) entry += size;
    else runtime += size;
  }
  assert.ok(runtime > 0, "fabric 模块不见了？");
  assert.ok(runtime <= RUNTIME_BUDGET_BYTES, `fabric 运行时源码 ${runtime}B 超出 ${RUNTIME_BUDGET_BYTES}B 预算`);
  assert.ok(entry > 0, "进程入口不见了？");
  assert.ok(entry <= ENTRY_BUDGET_BYTES, `fabric 进程入口 ${entry}B 超出 ${ENTRY_BUDGET_BYTES}B 预算`);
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
  // groups 必须覆盖 fabric（源码所在地）以及 agent-host / contract（消费与契约）：
  // 只改其中一处都会让体积或依赖悄悄涨回去。
  assert.deepEqual(STEPS["fabric-budget"].groups.sort(), ["agent-host", "contract", "fabric"]);
  assert.ok(PROFILES.changed.steps.includes("fabric-budget"));
});
