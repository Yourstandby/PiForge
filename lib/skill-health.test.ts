import assert from "node:assert/strict";
import test from "node:test";
import {
  ADMISSION_VERIFY_HEADING,
  DORMANT_AFTER_DAYS,
  DESCRIPTION_MAX_CHARS,
  EMPTY_SKILL_STAT,
  SUSPECT_MIN_USES,
  aggregateReads,
  checkSkillAdmission,
  classifySkillHealth,
  extractReferencedPaths,
  formatUsage,
  parseReadLog,
  skillNameFromPath,
} from "./skill-health.ts";

const DAY = 24 * 60 * 60 * 1000;

test("skillNameFromPath 只认 .pi/skills/<name>/SKILL.md", () => {
  assert.equal(skillNameFromPath("/repo/.pi/skills/w1-audit/SKILL.md"), "w1-audit");
  assert.equal(skillNameFromPath("C:\\repo\\.pi\\skills\\w2\\SKILL.md"), "w2");
  assert.equal(skillNameFromPath("/repo/.agents/skills/x/SKILL.md"), null);
  assert.equal(skillNameFromPath("/repo/.pi/skills/x/README.md"), null);
  assert.equal(skillNameFromPath(undefined), null);
});

test("parseReadLog 跳过坏行，保留好行", () => {
  const raw = ['{"name":"a","at":10}', "", "not json", '{"name":""}', '{"name":"b","at":20}'].join("\n");
  assert.deepEqual(parseReadLog(raw), [
    { name: "a", at: 10 },
    { name: "b", at: 20 },
  ]);
  assert.deepEqual(parseReadLog(null), []);
});

test("aggregateReads 只统计读侧事实，不编造 uses", () => {
  const stats = aggregateReads([
    { name: "a", at: 10 },
    { name: "a", at: 30 },
    { name: "b", at: 5 },
  ]);
  assert.equal(stats.skills.a.reads, 2);
  assert.equal(stats.skills.a.lastReadAt, 30);
  assert.equal(stats.skills.a.uses, 0);
  assert.equal(stats.skills.b.reads, 1);
});

test("extractReferencedPaths 保守提取，不把 1/2 当路径", () => {
  const paths = extractReferencedPaths("见 lib/ansi.ts 与 scripts/verify.mjs，比例 1/2，还有 https://x.com/a/b");
  assert.deepEqual(paths.sort(), ["lib/ansi.ts", "scripts/verify.mjs"]);
  assert.deepEqual(extractReferencedPaths("没有路径"), []);
});

test("stale：引用路径全部不存在才判，部分缺失只记理由", () => {
  const body = "见 " + ADMISSION_VERIFY_HEADING + "\n读 lib/gone.ts 和 scripts/gone.mjs";
  const allGone = classifySkillHealth({ name: "x", description: "d", body }, EMPTY_SKILL_STAT, { exists: () => false });
  assert.equal(allGone.state, "stale");

  const partial = classifySkillHealth({ name: "x", description: "d", body }, EMPTY_SKILL_STAT, {
    exists: (target: string) => target === "lib/gone.ts",
  });
  assert.equal(partial.state, "active");
  assert.match(partial.reasons.join(" "), /部分引用已不存在/);
});

test("dormant：从未被读过且文件已存在够久", () => {
  const now = 100 * DAY;
  const old = now - (DORMANT_AFTER_DAYS + 1) * DAY;
  const verdict = classifySkillHealth({ name: "x", description: "d", modifiedAt: old }, undefined, { now });
  assert.equal(verdict.state, "dormant");

  const fresh = classifySkillHealth({ name: "x", description: "d", modifiedAt: now - DAY }, undefined, { now });
  assert.equal(fresh.state, "active");
});

test("dormant：读过但很久没再被召回", () => {
  const now = 100 * DAY;
  const stat = { ...EMPTY_SKILL_STAT, reads: 3, lastReadAt: now - (DORMANT_AFTER_DAYS + 5) * DAY };
  assert.equal(classifySkillHealth({ name: "x", description: "d" }, stat, { now }).state, "dormant");
});

test("suspect：失败率达阈值且用够次数，stale 优先", () => {
  const now = 10 * DAY;
  const suspect = { ...EMPTY_SKILL_STAT, reads: 5, uses: SUSPECT_MIN_USES, failures: 2, lastReadAt: now };
  assert.equal(classifySkillHealth({ name: "x", description: "d" }, suspect, { now }).state, "suspect");

  const few = { ...EMPTY_SKILL_STAT, reads: 1, uses: 1, failures: 1, lastReadAt: now };
  assert.equal(classifySkillHealth({ name: "x", description: "d" }, few, { now }).state, "active");

  const staleAndSuspect = classifySkillHealth(
    { name: "x", description: "d", body: "读 lib/gone.ts" },
    suspect,
    { now, exists: () => false },
  );
  assert.equal(staleAndSuspect.state, "stale");
});

test("checkSkillAdmission 挡 description 超长与无验证段", () => {
  const good = checkSkillAdmission({
    name: "x",
    description: "短说明",
    body: ADMISSION_VERIFY_HEADING + "\n跑 npm run verify -- --changed",
  });
  assert.equal(good.ok, true);

  const long = checkSkillAdmission({
    name: "x",
    description: "d".repeat(DESCRIPTION_MAX_CHARS + 1),
    body: ADMISSION_VERIFY_HEADING,
  });
  assert.equal(long.ok, false);
  assert.match(long.errors.join(" "), /常驻成本/);

  const noVerify = checkSkillAdmission({ name: "x", description: "d", body: "随便写点" });
  assert.equal(noVerify.ok, false);
  assert.match(noVerify.errors.join(" "), /无法淘汰/);

  const noName = checkSkillAdmission({ name: "", description: "d", body: ADMISSION_VERIFY_HEADING });
  assert.equal(noName.ok, false);
});

test("formatUsage 显示 用成/读 而非总读", () => {
  assert.equal(formatUsage({ ...EMPTY_SKILL_STAT, reads: 7, uses: 3 }), "3/7");
  assert.equal(formatUsage(undefined), "0/0");
});
