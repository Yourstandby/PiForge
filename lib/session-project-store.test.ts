import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveSessionFiles,
  clearTrash,
  listProjectSessions,
  pruneTrash,
  TRASH_RETENTION_MS,
  trashStats,
} from "./session-project-store.ts";

async function withAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = await mkdtemp(join(tmpdir(), "piforge-project-store-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await run(agentDir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  }
}

async function writeSession(agentDir: string, dirName: string, id: string, cwd: string): Promise<string> {
  const dir = join(agentDir, "sessions", dirName);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  await writeFile(filePath, `${JSON.stringify({ type: "session", cwd })}\n`);
  return filePath;
}

test("a project root collects the whole family including folded tool directories", async () => {
  await withAgentDir(async (agentDir) => {
    const root = "D:/Pi/open_design/open-design";
    await writeSession(agentDir, "--d--pi-open_design-open-design--", "s1", root);
    await writeSession(agentDir, "--d--pi-open_design-open-design-.od-projects-331a--", "s2", `${root}/.od-projects/331a7a1c-4ba7-9dd8-e1f86e70df88`);
    await writeSession(agentDir, "--d--pi-open_design-open-design-.od-projects-b6e1--", "s3", `${root}/.od-projects/b6e1ed13-48db`);
    await writeSession(agentDir, "--d--pi-other--", "s4", "D:/Pi/other");
    const files = await listProjectSessions(root);
    assert.deepEqual(files.map((file) => file.id).sort(), ["s1", "s2", "s3"]);
    // 大小写 / 斜杠 / 尾斜杠不同的写法指向同一个项目。
    assert.equal((await listProjectSessions("d:\\PI\\open_design\\open-design\\")).length, 3);
    assert.deepEqual(await listProjectSessions(""), []);
  });
});

test("scratch sessions never count as a project's conversations", async () => {
  await withAgentDir(async (agentDir) => {
    const probe = join(tmpdir(), "piforge-probe").replace(/\\/g, "/");
    await writeSession(agentDir, "--probe--", "p1", probe);
    assert.deepEqual(await listProjectSessions(probe), []);
  });
});

test("archived batches are prunable only after the retention window", async () => {
  await withAgentDir(async (agentDir) => {
    await writeSession(agentDir, "--d--pi-x--", "s1", "D:/Pi/x");
    const files = await listProjectSessions("D:/Pi/x");
    assert.equal(files.length, 1);
    const dir = await archiveSessionFiles(files);
    assert.ok(dir.startsWith(join(agentDir, "trash")));
    const stats = await trashStats();
    assert.equal(stats.entries, 1);
    assert.ok(stats.bytes > 0);

    assert.equal(await pruneTrash(TRASH_RETENTION_MS), 0);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await utimes(dir, old, old);
    assert.equal(await pruneTrash(TRASH_RETENTION_MS), 1);
    assert.deepEqual(await trashStats(), { entries: 0, bytes: 0, oldest: null });

    // 手动清空不看年龄。
    await writeSession(agentDir, "--d--pi-y--", "s2", "D:/Pi/y");
    await archiveSessionFiles(await listProjectSessions("D:/Pi/y"));
    assert.equal(await clearTrash(), 1);
    assert.equal((await trashStats()).entries, 0);
  });
});
