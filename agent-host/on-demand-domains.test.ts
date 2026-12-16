import assert from "node:assert/strict";
import test from "node:test";
import { desktopRuntimeTools } from "./desktop-runtime-tools.ts";
import {
  ALWAYS_DECLARED_DOMAINS,
  DEFAULT_ON_DEMAND_DOMAINS,
  DISCOVERY_ONLY_DOMAINS,
  ON_DEMAND_DOMAINS,
  enabledOnDemandDomains,
} from "../lib/domain-tools.ts";

const REGISTERED = [
  { name: "read", description: "" },
  { name: "bash", description: "" },
  { name: "browser", description: "" },
  { name: "shell", description: "" },
  { name: "fleet", description: "" },
  { name: "memory", description: "" },
  { name: "orchestrator", description: "" },
  { name: "tool_search", description: "" },
];

function withEnvValue<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env.PIFORGE_ON_DEMAND_DOMAINS;
  if (value === undefined) delete process.env.PIFORGE_ON_DEMAND_DOMAINS;
  else process.env.PIFORGE_ON_DEMAND_DOMAINS = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.PIFORGE_ON_DEMAND_DOMAINS;
    else process.env.PIFORGE_ON_DEMAND_DOMAINS = previous;
  }
}

test("defaults: shell is on-demand (step 8 A/B)", () => {
  assert.deepEqual(enabledOnDemandDomains({}), [...DEFAULT_ON_DEMAND_DOMAINS]);
  assert.deepEqual([...DEFAULT_ON_DEMAND_DOMAINS], ["shell"]);
  assert.deepEqual(enabledOnDemandDomains({ PIFORGE_ON_DEMAND_DOMAINS: "0" }), []);
  assert.deepEqual(enabledOnDemandDomains({ PIFORGE_ON_DEMAND_DOMAINS: "1" }), [...ON_DEMAND_DOMAINS]);
  assert.deepEqual(enabledOnDemandDomains({ PIFORGE_ON_DEMAND_DOMAINS: "browser,shell" }), [
    "browser",
    "shell",
  ]);
});

test("方案 B：按需发现域（browser/fleet/memory/orchestrator）永不进声明集合", () => {
  withEnvValue(undefined, () => {
    const declared = desktopRuntimeTools("full", "default", true, REGISTERED, []);
    assert.ok(!declared.includes("shell"), "shell waits for tool_search by default");
    for (const domain of DISCOVERY_ONLY_DOMAINS) {
      assert.ok(!declared.includes(domain), `${domain} must stay out of declarations`);
    }
    // tool_search 就算把它们激活，也不回到声明集合（codemode 段的一行命名空间够用）。
    const activated = desktopRuntimeTools("full", "default", true, REGISTERED, [
      ...DISCOVERY_ONLY_DOMAINS,
    ]);
    for (const domain of DISCOVERY_ONLY_DOMAINS) {
      assert.ok(!activated.includes(domain), `${domain} must not be declared after activation`);
    }
    for (const domain of ALWAYS_DECLARED_DOMAINS) {
      if (DEFAULT_ON_DEMAND_DOMAINS.includes(domain) || (DISCOVERY_ONLY_DOMAINS as readonly string[]).includes(domain)) continue;
      assert.ok(declared.includes(domain), `${domain} must be declared by default`);
    }
  });
});

test("PIFORGE_ON_DEMAND_DOMAINS=0 也不放开按需发现域，只放开 shell", () => {
  withEnvValue("0", () => {
    const declared = desktopRuntimeTools("full", "default", true, REGISTERED, []);
    for (const domain of [...ALWAYS_DECLARED_DOMAINS, ...ON_DEMAND_DOMAINS]) {
      if ((DISCOVERY_ONLY_DOMAINS as readonly string[]).includes(domain)) {
        assert.ok(!declared.includes(domain), `${domain} stays discovery-only`);
        continue;
      }
      assert.ok(declared.includes(domain), `${domain} must be declared with =0`);
    }
  });
});

test("PIFORGE_ON_DEMAND_DOMAINS=1 下 memory 按需、按需发现域照旧不声明", () => {
  withEnvValue("1", () => {
    const declared = desktopRuntimeTools("full", "default", true, REGISTERED, []);
    for (const domain of ON_DEMAND_DOMAINS) {
      assert.ok(!declared.includes(domain), `${domain} must stay undeclared until activated`);
    }
    for (const domain of DISCOVERY_ONLY_DOMAINS) {
      assert.ok(!declared.includes(domain), `${domain} stays discovery-only`);
    }
  });
});

test("显式点名 discovery-only 域也不会被声明", () => {
  withEnvValue("shell,memory,orchestrator,fleet", () => {
    assert.deepEqual([...enabledOnDemandDomains()], ["shell", "memory"]);
    const declared = desktopRuntimeTools("full", "default", true, REGISTERED, []);
    for (const domain of DISCOVERY_ONLY_DOMAINS) {
      assert.ok(!declared.includes(domain), `${domain} must stay undeclared`);
    }
  });
});

test("plan mode 与 full 声明同一份工具（切换不破前缀）", () => {
  const plan = desktopRuntimeTools("plan", "default", true, REGISTERED, []);
  const full = desktopRuntimeTools("full", "default", true, REGISTERED, []);
  assert.deepEqual(plan.slice().sort(), full.slice().sort());
});

test("激活尖峰回归护栏：shell 激活只加 1 个工具，且不会撤销已激活的域", () => {
  withEnvValue("shell,memory", () => {
    const addedBetween = (previous: string[], next: string[]) => next.filter((n) => !previous.includes(n));
    const removedBetween = (previous: string[], next: string[]) => previous.filter((n) => !next.includes(n));

    const step0 = desktopRuntimeTools("full", "default", true, REGISTERED, []);
    assert.ok(!step0.includes("shell"), "shell must wait for tool_search");

    const step1 = desktopRuntimeTools("full", "default", true, REGISTERED, ["shell"]);
    assert.deepEqual(addedBetween(step0, step1), ["shell"]);
    assert.deepEqual(removedBetween(step0, step1), []);

    // memory 属按需发现域：激活也不进声明集合。
    const step2 = desktopRuntimeTools("full", "default", true, REGISTERED, ["shell", "memory"]);
    assert.deepEqual(addedBetween(step1, step2), []);
    assert.deepEqual(removedBetween(step1, step2), []);
  });
});

test("codemode 关闭时按需发现域退回直接声明（功能不丢）", () => {
  const declared = desktopRuntimeTools("full", "default", false, REGISTERED, []);
  for (const domain of DISCOVERY_ONLY_DOMAINS) {
    assert.ok(declared.includes(domain), `${domain} must fall back to declared when codemode off`);
  }
});
