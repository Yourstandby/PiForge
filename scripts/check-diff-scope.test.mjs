import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_LINES,
  classify,
  isDenied,
  matchesPath,
  parseScopeEnv,
  parseScopeFile,
  sumNumstat,
} from "./check-diff-scope.mjs";

test("parseScopeEnv 逗号分隔 + 反斜杠归一，空串返回 null", () => {
  assert.deepEqual(parseScopeEnv("lib/, agent-host\\agent-host.ts").paths, ["lib", "agent-host/agent-host.ts"]);
  assert.equal(parseScopeEnv(""), null);
  assert.equal(parseScopeEnv("   "), null);
  assert.equal(parseScopeEnv("lib/").owner, "AGENT_SCOPE");
  assert.equal(parseScopeEnv("lib/").maxLines, DEFAULT_MAX_LINES);
});

test("parseScopeFile 校验 paths，缺省字段有默认值", () => {
  const scope = parseScopeFile(JSON.stringify({ owner: "agent-3", paths: ["lib/"] }));
  assert.equal(scope.owner, "agent-3");
  assert.equal(scope.maxLines, DEFAULT_MAX_LINES);
  assert.deepEqual(scope.deny, []);
  assert.throws(() => parseScopeFile("{}"), /缺少 paths/);
});

test("matchesPath 支持目录前缀与具体文件", () => {
  assert.equal(matchesPath("lib/ansi.ts", "lib"), true);
  assert.equal(matchesPath("lib/ansi.ts", "lib/"), true);
  assert.equal(matchesPath("lib/ansi.ts", "lib/ansi.ts"), true);
  assert.equal(matchesPath("lib2/ansi.ts", "lib"), false);
  assert.equal(matchesPath("lib/ansi.ts", "components"), false);
});

test("isDenied 拦住构建产物、锁文件、CI 配置", () => {
  for (const file of [
    "out/index.html",
    "out-a/index.html",
    ".next-static/chunk.js",
    ".next-static-a/chunk.js",
    "agent-host/dist/lib/x.js",
    "agent-host/bundle-a/host.mjs",
    "release/win-unpacked/PiForge.exe",
    "package-lock.json",
    "yarn.lock",
    ".github/workflows/ci.yml",
    "node_modules/x/index.js",
  ]) {
    assert.equal(isDenied(file), true, `应拦住 ${file}`);
  }
  for (const file of ["lib/ansi.ts", "scripts/verify.mjs", "docs/parallel-agents.md"]) {
    assert.equal(isDenied(file), false, `不该拦 ${file}`);
  }
});

test("classify 分开 allowed / out-of-scope / deny", () => {
  const scope = { owner: "agent-1", paths: ["lib/"], deny: [], maxLines: 400 };
  const { allowed, violations } = classify(["lib/a.ts", "agent-host/b.ts", "out/c.html"], scope);
  assert.deepEqual(allowed, ["lib/a.ts"]);
  assert.deepEqual(
    violations.map((row) => [row.file, row.reason]),
    [["agent-host/b.ts", "out-of-scope"], ["out/c.html", "deny"]],
  );
});

test("sumNumstat 跳过二进制行，累加新增+删除", () => {
  assert.equal(sumNumstat("10\t2\tlib/a.ts\n3\t0\tlib/b.ts\n-\t-\tpublic/logo.png\n"), 15);
  assert.equal(sumNumstat(""), 0);
});
