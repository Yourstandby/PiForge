import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addAllowedRoot,
  getAllowedRoots,
  isPathAllowed,
} from "./allowed-roots.ts";

test("allowed roots are canonicalized (macOS /var → /private/var)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-allowed-root-"));
  try {
    addAllowedRoot(dir);
    const roots = await getAllowedRoots();
    assert.ok(roots.has(await realpath(dir)), "root must be stored as its realpath");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sidebar project paths are allowed roots (new project before any session)", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-"));
  const project = mkdtempSync(join(tmpdir(), "pi-project-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    writeFileSync(join(agentDir, "sidebar-preferences.json"), JSON.stringify({ paths: [project] }));
    addAllowedRoot(agentDir); // 清掉上一个用例的 roots 缓存
    const roots = await getAllowedRoots();
    assert.ok(roots.has(await realpath(project)), "sidebar project must be an allowed root");
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    rmSync(project, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("runner-like paths are not implicitly allowed", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-runner-"));
  try {
    mkdirSync(join(base, "runner"));
    assert.equal(
      isPathAllowed(join(base, "runner", "secret.txt"), new Set([join(base, "allowed")])),
      false,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
