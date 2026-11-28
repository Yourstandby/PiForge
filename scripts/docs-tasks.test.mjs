import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tasksDir = path.join(repoRoot, "docs", "tasks");

test("每个任务目录都是三件套：README + SKILL + scripts/check.mjs", () => {
  const dirs = readdirSync(tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.ok(dirs.length > 0, "docs/tasks 下至少有一个任务");
  for (const dir of dirs) {
    for (const part of ["README.md", "SKILL.md", path.join("scripts", "check.mjs")]) {
      assert.ok(
        existsSync(path.join(tasksDir, dir, part)),
        `docs/tasks/${dir} 缺少 ${part}（三件套缺一，agent 就没法自检）`,
      );
    }
  }
});

test("任务索引列出了每一个任务目录", () => {
  const index = readFileSync(path.join(tasksDir, "README.md"), "utf8");
  const dirs = readdirSync(tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (const dir of dirs) {
    assert.ok(index.includes(`${dir}/`), `docs/tasks/README.md 的索引里没有 ${dir}/`);
  }
});

test("每个 SKILL.md 都给出可执行的命令，而不是散文", () => {
  const dirs = readdirSync(tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (const dir of dirs) {
    const skill = readFileSync(path.join(tasksDir, dir, "SKILL.md"), "utf8");
    assert.match(skill, /```bash|node |npm run /, `docs/tasks/${dir}/SKILL.md 里没有命令`);
  }
});
