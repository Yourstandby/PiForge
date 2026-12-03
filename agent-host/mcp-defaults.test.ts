import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SEEDED_FLAG,
  applyCoreExposureForMode,
  ensureRecommendedMcpServer,
  hasCoreMcpServer,
  resolveCoreMcpBinary,
} from "./mcp-defaults.ts";

/** 造一个最小的 LoadedMcpConfig：只关心 name/config.exposure。 */
function loaded(servers: Array<{ name: string; exposure?: string }>) {
  return {
    servers: servers.map((entry) => ({
      name: entry.name,
      source: "test",
      config: { command: "x", ...(entry.exposure ? { exposure: entry.exposure } : {}) },
    })),
    errors: [],
  } as unknown as Parameters<typeof applyCoreExposureForMode>[0];
}

test("applyCoreExposureForMode: on 模式原样返回，不动用户配好的暴露方式", () => {
  const config = loaded([{ name: "piforge-core", exposure: "direct" }]);
  assert.equal(applyCoreExposureForMode(config, "on"), config);
});

test("applyCoreExposureForMode: only 模式把侧件改成 codemode（脚本仍可调）", () => {
  const config = loaded([
    { name: "piforge-core", exposure: "direct" },
    { name: "other", exposure: "direct" },
  ]);
  const result = applyCoreExposureForMode(config, "only");
  const byName = new Map(result.servers.map((entry) => [entry.name, entry]));
  assert.equal((byName.get("piforge-core")!.config as { exposure?: string }).exposure, "codemode");
  // 别的 server 一律不碰：用户自己配的暴露方式不该被我们的特例带跑。
  assert.equal((byName.get("other")!.config as { exposure?: string }).exposure, "direct");
  // codemode 暴露会让 SDK 需要 codemode 工具，显式打开。
  assert.equal(result.autoEnableCodemode, true);
  // 不改原对象。
  assert.equal((config.servers[0]!.config as { exposure?: string }).exposure, "direct");
});

function withAgentDir(run: (agentDir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "piforge-mcp-defaults-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readConfig(agentDir: string): Record<string, unknown> {
  const path = join(agentDir, "mcp.json");
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("resolveCoreMcpBinary: env 优先于 resources 与开发树", () => {
  const envPath = join("custom", "piforge-core-mcp.exe");
  const resourcePath = join("app", "resources", "piforge-core", "piforge-core-mcp.exe");
  const devPath = join("repo", "rust-core", "target", "release", "piforge-core-mcp.exe");
  const seen: string[] = [];
  const resolved = resolveCoreMcpBinary({
    env: { PIFORGE_CORE_MCP: envPath, PIFORGE_RESOURCES_PATH: join("app", "resources") },
    projectRoot: join("repo"),
    exists: (path) => {
      seen.push(path);
      return path === envPath || path === resourcePath || path === devPath;
    },
  });
  assert.equal(resolved, envPath);
  // 命中第一个就停，不再往下探。
  assert.equal(seen.length, 1);
});

test("resolveCoreMcpBinary: 认 CARGO_TARGET_DIR（本机被全局改写）", () => {
  // 候选名由平台决定（非 Windows 没有 .exe 后缀），断言不能写死 .exe，
  // 否则这条只在这种平台上绿：本机 Windows 通过、CI 的 ubuntu/macOS 报 actual: null。
  const exe = process.platform === "win32" ? "piforge-core-mcp.exe" : "piforge-core-mcp";
  const cargoPath = join("cargo-target", "release", exe);
  assert.equal(
    resolveCoreMcpBinary({
      env: { CARGO_TARGET_DIR: join("cargo-target") },
      projectRoot: join("repo"),
      exists: (path) => path === cargoPath,
    }),
    cargoPath,
  );
});

test("ensureRecommendedMcpServer: 缺失时补 piforge-core 并写标记", () => {
  withAgentDir((agentDir) => {
    const result = ensureRecommendedMcpServer(agentDir, {
      env: { PIFORGE_CORE_MCP: "/opt/piforge-core-mcp" },
      exists: (path) => path === "/opt/piforge-core-mcp",
    });
    assert.equal(result.written, true);
    const config = readConfig(agentDir);
    assert.equal(config[SEEDED_FLAG], true);
    const servers = config.mcpServers as Record<string, { command?: string; exposure?: string }>;
    assert.equal(servers["piforge-core"]?.command, "/opt/piforge-core-mcp");
    // 直接声明：这类只读工具没必要让模型先 tool_search。
    assert.equal(servers["piforge-core"]?.exposure, "direct");
  });
});

test("已有同名条目时不覆盖用户配置", () => {
  withAgentDir((agentDir) => {
    writeFileSync(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { "piforge-core": { command: "C:/custom/core.exe", exposure: "deferred" } } }),
      "utf8",
    );
    const result = ensureRecommendedMcpServer(agentDir, {
      env: { PIFORGE_CORE_MCP: "/opt/piforge-core-mcp" },
      exists: () => true,
    });
    assert.equal(result.written, false);
    assert.equal(result.skipped, "exists");
    const servers = readConfig(agentDir).mcpServers as Record<string, { command?: string }>;
    assert.equal(servers["piforge-core"]?.command, "C:/custom/core.exe");
  });
});

test("用户删掉条目后不会再被塞回来（标记已写）", () => {
  withAgentDir((agentDir) => {
    ensureRecommendedMcpServer(agentDir, { env: { PIFORGE_CORE_MCP: "/opt/a" }, exists: () => true });
    // 用户手动删掉
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {}, [SEEDED_FLAG]: true }), "utf8");
    const second = ensureRecommendedMcpServer(agentDir, { env: { PIFORGE_CORE_MCP: "/opt/a" }, exists: () => true });
    assert.equal(second.written, false);
    assert.equal(second.skipped, "already-seeded");
    assert.deepEqual(readConfig(agentDir).mcpServers, {});
  });
});

test("没有二进制时只写标记，不造空条目", () => {
  withAgentDir((agentDir) => {
    const result = ensureRecommendedMcpServer(agentDir, { env: {}, exists: () => false });
    assert.equal(result.written, false);
    assert.equal(result.skipped, "no-binary");
    const config = readConfig(agentDir);
    assert.equal(config[SEEDED_FLAG], true);
    assert.deepEqual(config.mcpServers ?? {}, {});
  });
});

test("hasCoreMcpServer: 认启用状态，禁用/空命令都算没有", () => {
  assert.equal(hasCoreMcpServer({ mcpServers: { "piforge-core": { command: "x" } } }), true);
  assert.equal(hasCoreMcpServer({ mcpServers: { "piforge-core": { command: "x", disabled: true } } }), false);
  assert.equal(hasCoreMcpServer({ mcpServers: { "piforge-core": { command: "x", enabled: false } } }), false);
  assert.equal(hasCoreMcpServer({ mcpServers: { "piforge-core": { command: "  " } } }), false);
  assert.equal(hasCoreMcpServer({ mcpServers: {} }), false);
  assert.equal(hasCoreMcpServer(null), false);
});
